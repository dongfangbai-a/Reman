// 公开证据只有一份可校验的 JSON；没有文件树、成员路径、链接或原始 JSON 透传。
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { batchDefinition, check, evalDir } from './evidence.mjs';
import { summarize, verify } from './results.mjs';

const format = 'reman-scores-v2';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const tb = 'terminal-bench';
const pb = 'programbench';
const agents = { reman: 'reman-runtime', cc: 'claude-code', dsh: 'deepseek-harness' };
const number = n => Number.isSafeInteger(n) && n >= 0;
const encode = value => Buffer.from(JSON.stringify(value) + '\n');

// 只取运行名、试次标识、数值和判分枚举，不传自由文本、模型端点或工作路径。
function project(row) {
	const { run, hit, miss, output, seconds, usageSource, completed, unreported } = row;
	if (row.bench === 'ProgramBench') {
		return { run, seconds, usageSource, hit, miss, output, statuses: row.statuses };
	}
	const trial = row.evidence.split('/').at(-2);
	return { run, trial, started: row.started, seconds, usageSource, completed, unreported, hit, miss, output, reward: row.reward };
}

export function buildPackage(id, source, base = evalDir) {
	const result = summarize(id, source);
	verify(result, base);
	const payload = { format, batch: id, records: source.rows.map(project) };
	const bytes = gzipSync(encode(payload), { level: 9 });
	const restored = inspectPackage(id, bytes, base);
	check(isDeepStrictEqual(result.rows, restored.result.rows), '归档前后运行明细不一致');
	return { bytes, manifest: restored.manifest };
}

// 只按仓库中已登记的运行名恢复；不把包内字符串当任意路径。只在完整校验后返回可写出的文件。
export function inspectPackage(id, bytes, base = evalDir) {
	const { batch, runs } = batchDefinition(id, base);
	check(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id), '非法批次名');
	// 只接收无可选文件名、注释和扩展头的 gzip。
	check(bytes[3] === 0, '归档头含额外字段');
	let raw, data;
	try {
		raw = gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 });
		data = JSON.parse(raw);
	} catch {
		throw new Error('归档损坏、超限或不是结构化 JSON');
	}
	check(data?.format === format && data.batch === id, '归档格式或批次不符');
	check(Array.isArray(data.records) && data.records.length === runs.length, '包内运行数不符');
	const files = new Map();
	const counts = { ...batch.counts };
	const rows = runs.map((run, i) => {
		const record = data.records[i];
		check(record?.run === run, `清单第 ${i + 1} 场缺失、重复或顺序不符`);
		const { started, trial, hit, miss, output, reward, seconds, statuses } = record;
		check(Number.isFinite(seconds) && seconds >= 0, '执行时长无效');
		check([hit, miss, output].every(n => n === null || number(n)), '归档 Token 数无效');
		const { usageSource, completed, unreported } = record;
		const common = { run, seconds, usageSource, hit, miss, output };
		const match = /^\d{4}-\d{4}-(cc|dsh|reman)-([\w-]+__([\w.-]+)\.[a-f0-9]+)$/.exec(run);
		if (match) {
			check(usageSource === 'run.usage', 'PB 用量来源无效');
			const [, agent, task, label] = match;
			check(Array.isArray(statuses) && statuses.length && statuses.every(s => ['passed', 'failure', 'skipped'].includes(s)), '测试状态无效');
			const passed = statuses.filter(s => s === 'passed').length;
			const evidence = `eval/evidence/${pb}/${run}`;
			files.set(`${evidence}/run.json`, { agent, task, elapsed_seconds: seconds, usage: { input: miss, cacheRead: hit, output } });
			files.set(`${evidence}/${task}/${task}.eval.json`, { test_results: statuses.map(status => ({ status })) });
			counts[pb]--;
			return { ...common, bench: 'ProgramBench', agent, task: label, statuses, tests_passed: passed, tests_total: statuses.length,
				reward: Number(passed === statuses.length), time_source: 'run.json 的 elapsed_seconds', evidence };
		}
		const agent = run.split('-')[0];
		check(Object.hasOwn(agents, agent) && typeof trial === 'string' && /^[a-z0-9][a-z0-9.-]*__[A-Za-z0-9]{7}$/.test(trial), '试次标识无效');
		const task = trial.split('__')[0];
		check(batch.mode !== 'repeated' || run.endsWith(`-${task}`), '试次与清单中的题目不符');
		check(number(started) && [0, 1].includes(reward) && Math.round(seconds * 1000) / 1000 === seconds, '开始时间、时长或判分无效');
		check((hit === null && miss === null) || (number(hit) && number(miss) && number(hit + miss)), '输入用量无法复核');
		const supplemental = usageSource === 'model_requests';
		if (supplemental) {
			check(batch.timeoutUsage && agent === 'reman' && [hit, miss, output, completed, unreported].every(number) && completed > 0, '补录用量无效');
			Object.assign(common, { completed, unreported });
		} else {
			check(usageSource === 'agent_result', 'TB 用量来源无效');
		}
		const evidence = `eval/evidence/${tb}/${run}/${trial}/result.json`;
		files.set(evidence, {
			trial_name: trial, task_name: `${tb}/${task}`, source: batch.source,
			config: { agent: { model_name: batch.model } }, agent_info: { name: agents[agent] },
			agent_execution: { started_at: new Date(started).toISOString(), finished_at: new Date(started + Math.round(seconds * 1000)).toISOString() },
			// 不把数据库补录伪装成 Harbor 的原始回报。
			...(supplemental ? {
				exception_info: { exception_type: 'AgentTimeoutError' }, reman_usage: { completed, unreported, hit, miss, output },
			} : { agent_result: { n_input_tokens: hit === null ? null : hit + miss, n_cache_tokens: hit, n_output_tokens: output } }),
			verifier_result: { rewards: { reward } },
		});
		counts[tb]--;
		return { ...common, bench: 'Terminal-Bench', agent, task, started, reward, time_source: 'result.json 的 agent_execution', evidence };
	});
	check(Object.values(counts).every(n => n === 0), '归档基准数量不符');
	// 重新编码逐字节比较，拒绝多余字段、重复的 JSON 键和拼接的其他内容。
	check(raw.equals(encode({ format, batch: id, records: rows.map(project) })), '归档含非白名单字段或非规范内容');
	const result = summarize(id, { batch, rows });
	verify(result, base);
	const manifest = {
		format, batch: id, name: `${id}-scores.json.gz`, size: bytes.length, sha256: sha256(bytes),
		pricePerMillion: batch.pricePerMillion ?? null,
		supplemented: rows.filter(r => r.usageSource === 'model_requests').length,
		unreportedRequests: result.files.get('results.json').unreportedRequests,
		runs: rows.map(r => r.run), counts: batch.counts, missingUsage: rows.filter(r => [r.hit, r.miss, r.output].includes(null)).length,
	};
	return { manifest, files, result };
}
