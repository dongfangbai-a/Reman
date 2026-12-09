import { realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { invalid } from '../common/errors.ts';
import { isRecord } from '../common/json.ts';
import { isInside, resolveToolPath } from '../tools/paths.ts';
import type { DataProtection } from '../tools/protection.ts';
import type { ICustomToolDefinition } from './definition.ts';

/** 一次调用实际读写的绝对路径。 */
export interface IToolAccessPaths {
	readonly reads: readonly string[];
	readonly writes: readonly string[];
}

export interface ICheckedAccessPaths extends IToolAccessPaths {
	/** 审批时记录的真实路径；执行前必须完全一致。 */
	readonly realReads: readonly string[];
	readonly realWrites: readonly string[];
	/** 审批时已确认的受保护原因；执行前不能新增。 */
	readonly protectedReasons: readonly string[];
}

export function accessPaths(workingDirectory: string, tool: ICustomToolDefinition, args: Record<string, unknown>): IToolAccessPaths {
	const reads = new Set<string>();
	const writes = new Set<string>();
	for (const access of tool.accesses ?? []) {
		const target = access.mode === 'read' ? reads : writes;
		for (const pointer of access.paths) {
			for (const value of valuesAt(pointer, tool.parameters, args)) {
				if (typeof value !== 'string') throw invalid(`自定义工具 ${tool.name} 的路径参数 ${pointer} 必须是字符串或字符串数组`);
				target.add(resolveToolPath(workingDirectory, value));
			}
		}
	}
	return { reads: [...reads], writes: [...writes] };
}

/** 受保护数据总是审批；普通读取不审批。写入路径另由 auto 规则判断。 */
export async function protectedAccessReasons(protection: DataProtection, paths: IToolAccessPaths): Promise<string[]> {
	const reasons = await protection.readReasons(paths.reads);
	for (const path of paths.writes) {
		const touch = await protection.touch(path);
		if (touch) reasons.push(touch.reason);
	}
	return [...new Set(reasons)];
}

export async function outsideWriteReasons(workingDirectory: string, paths: IToolAccessPaths): Promise<string[]> {
	const reasons: string[] = [];
	for (const path of paths.writes) {
		if (!await isInside(workingDirectory, path)) reasons.push(`工作目录以外：${path}`);
	}
	return reasons;
}

/** 解析真实路径：文件可以不存在，从最近的已存在父目录开始。 */
export async function realToolPath(path: string): Promise<string> {
	for (let current = path; ; current = dirname(current)) {
		try {
			return join(await realpath(current), relative(current, path));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(current) === current) throw invalid(`无法解析真实路径：${path}`);
		}
	}
}

export async function checkAccessPaths(protection: DataProtection, paths: IToolAccessPaths): Promise<ICheckedAccessPaths> {
	const protectedReasons = await protectedAccessReasons(protection, paths);
	const [realReads, realWrites] = await Promise.all([Promise.all(paths.reads.map(realToolPath)), Promise.all(paths.writes.map(realToolPath))]);
	return { ...paths, realReads, realWrites, protectedReasons };
}

/** 执行前复核：真实目标变化、新出现的敏感路径都不能放行；审批时已允许的敏感访问不重复拒绝。 */
export async function verifyAccessPaths(protection: DataProtection, checked: ICheckedAccessPaths): Promise<void> {
	const reasons = await protectedAccessReasons(protection, checked);
	const added = reasons.filter(reason => !checked.protectedReasons.includes(reason));
	if (added.length > 0) throw invalid(`执行前检查未通过：${added.join('；')}`);
	const [realReads, realWrites] = await Promise.all([Promise.all(checked.reads.map(realToolPath)), Promise.all(checked.writes.map(realToolPath))]);
	if (realReads.some((path, index) => path !== checked.realReads[index]) || realWrites.some((path, index) => path !== checked.realWrites[index])) {
		throw invalid('审批后文件路径的真实目标发生变化，请重新调用');
	}
}

/** 按 JSON Pointer 取参数；* 只展开数组元素，不匹配对象字段。 */
function valuesAt(pointer: string, schema: Record<string, unknown>, args: Record<string, unknown>): unknown[] {
	const segments = pointer.split('/').slice(1).map(unescapePointer);
	let currentSchema: unknown = schema;
	let values: unknown[] = [args];
	for (const segment of segments) {
		if (segment === '*') {
			if (!isRecord(currentSchema) || currentSchema['type'] !== 'array') throw invalid(`路径 ${pointer} 的 * 只能用于数组`);
			const next: unknown[] = [];
			for (const value of values) {
				if (!Array.isArray(value)) throw invalid(`路径 ${pointer} 的参数不是数组`);
				next.push(...value);
			}
			values = next;
			currentSchema = isRecord(currentSchema) ? currentSchema['items'] : undefined;
			continue;
		}
		if (!isRecord(currentSchema) || !isRecord(currentSchema['properties']) || !(segment in currentSchema['properties'])) {
			throw invalid(`路径 ${pointer} 不在参数 Schema 中`);
		}
		currentSchema = currentSchema['properties'][segment];
		const next: unknown[] = [];
		for (const value of values) {
			if (!isRecord(value) || !(segment in value)) continue;
			next.push(value[segment]);
		}
		values = next;
	}
	const type = isRecord(currentSchema) ? currentSchema['type'] : undefined;
	if (type !== 'string' && !(type === 'array' && isRecord(currentSchema) && isRecord(currentSchema['items']) && currentSchema['items']['type'] === 'string')) {
		throw invalid(`路径 ${pointer} 必须指向字符串或字符串数组`);
	}
	return values.flatMap(value => Array.isArray(value) ? value : [value]);
}

function unescapePointer(segment: string): string {
	return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}
