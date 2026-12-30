import { isRecord } from '../common/json.ts';
import type { NumberCorrection } from '../timeline/timeline.ts';
import { compactionPrompt } from './compactionPrompt.ts';
import type { IOptimizationRequest } from './optimizer.ts';

/** 每次模型输出独立计数。第二份才可过滤一个真正不存在的编号，也占总限额。 */
const MAX_CORRECTIONS = 3;
const MAX_MISSING = 1;
const MAX_REPLAY_PROBLEMS = 8;
export const MAX_NUMBER_EXAMPLES = 30;
/** 每条摘要最多留几个关键词，每个关键词最长多少字符：再长就是整句话了。 */
const MAX_KEYWORDS = 10;
const MAX_KEYWORD_LENGTH = 64;

export type ContextOperation =
	| { readonly op: 'summarize'; readonly numbers: readonly number[]; readonly summary: string; readonly keywords: readonly string[] }
	| { readonly op: 'prune'; readonly numbers: readonly number[] };

/** 先收集每项明确指定的可处理组，再统一排除冲突。不能让先写的摘除抢走后面打算摘要的内容。 */
export function checkOperations(ops: readonly unknown[], request: Pick<IOptimizationRequest, 'groups' | 'numberGroups'>, attempt: 1 | 2) {
	const problems = new ContextProblems();
	const claims = new Map<number, { summaries: number; prunes: number }>();
	// 只写了组内编号不能替模型选中整组，但其他操作若要处理该组，仍需识别实际内容重叠。
	const internalSummaries = new Set<number>();
	const internalPrunes = new Set<number>();
	const candidates: ContextOperation[] = [];
	const fixes: { correction: NumberCorrection; count: number; operation?: ContextOperation }[] = [];
	for (const op of ops) {
		if (!isRecord(op) || (op.op !== 'summarize' && op.op !== 'prune')) {
			problems.count('invalidOps');
			continue;
		}
		const ids = readContentNumbers(op.ids);
		if (!ids) {
			problems.count('idsNeedNumbers');
			continue;
		}
		const numbers: number[] = [];
		const operation: ContextOperation = op.op === 'prune' ? { op: 'prune', numbers } : {
			op: 'summarize', numbers, summary: typeof op.summary === 'string' ? op.summary.trim() : '', keywords: readKeywords(op.keywords),
		};
		let invalid = false;
		if (operation.op === 'summarize' && !operation.summary) {
			problems.count('emptySummary');
			invalid = true;
		}
		for (const [number, count] of ids) {
			if (!request.groups.has(number)) {
				const group = request.numberGroups.get(number);
				if (group === undefined) {
					fixes.push({ correction: { kind: 'missing', number }, count, operation });
					if (attempt === 1) invalid = true;
				} else if (group !== number && request.groups.has(group) && ids.has(group)) {
					// 只消掉同一操作已经明确选中的组内编号。不补选其他组，也不跨操作认领。
					fixes.push({ correction: { kind: 'covered', number, group }, count, operation });
				} else {
					if (request.groups.has(group)) (op.op === 'summarize' ? internalSummaries : internalPrunes).add(group);
					problems.number('notProcessable', number, count);
					invalid = true;
				}
				continue;
			}
			numbers.push(number);
			if (count > 1) fixes.push({ correction: { kind: 'duplicate', number }, count: count - 1, operation });
			const claim = claims.get(number) ?? { summaries: 0, prunes: 0 };
			if (op.op === 'summarize') claim.summaries++;
			else claim.prunes++;
			claims.set(number, claim);
		}
		if (!invalid && numbers.length) candidates.push(operation);
	}

	const conflicts = new Set<number>();
	for (const [number, { summaries, prunes }] of claims) {
		if (prunes > 1) fixes.push({ correction: { kind: 'duplicate', number }, count: prunes - 1 });
		// 多个摘除意图相同，只算一方。任何其他摘要或与摘要重叠的组内引用都是冲突。
		const overlap = internalSummaries.has(number) || (summaries > 0 && internalPrunes.has(number));
		const sides = summaries + Number(prunes > 0) + Number(overlap);
		if (sides > 1) {
			conflicts.add(number);
			problems.number('duplicated', number, sides - 1);
		}
	}
	const total = fixes.reduce((sum, fix) => sum + fix.count, 0);
	const missing = fixes.reduce((sum, fix) => sum + (fix.correction.kind === 'missing' ? fix.count : 0), 0);
	const rejected = total > MAX_CORRECTIONS || missing > MAX_MISSING ? compactionPrompt.problems.numberLimit(total, missing) : undefined;
	const context: ContextOperation[] = [];
	const numberCorrections: NumberCorrection[] = [];
	const accepted = new Set<ContextOperation>();
	const pruned = new Map<number, number>();
	if (!rejected) {
		for (const operation of candidates) {
			if (operation.numbers.some(number => conflicts.has(number))) continue;
			accepted.add(operation);
			if (operation.op === 'summarize') {
				context.push(operation);
				continue;
			}
			// 只在最终存活的摘除之间去重；一项因其他编号冲突被跳过时，不得占用无冲突的编号。
			const numbers: number[] = [];
			for (const number of operation.numbers) {
				const previous = pruned.get(number) ?? 0;
				if (!previous) numbers.push(number);
				pruned.set(number, previous + 1);
			}
			if (numbers.length) context.push({ op: 'prune', numbers });
		}
	}
	for (const { correction, count, operation } of fixes) {
		// 跨项重复摘除只把真正去掉的次数记为修正。冲突、越限等导致整项跳过时仍报告未修正的次数。
		const corrected = operation ? (accepted.has(operation) ? count : 0) : Math.max(0, (pruned.get(correction.number) ?? 0) - 1);
		for (let i = 0; i < corrected; i++) numberCorrections.push(correction);
		if (count > corrected) problems.number(correction.kind === 'missing' ? 'notExist' : 'redundant', correction.number, count - corrected);
	}
	return { context, problems, numberCorrections, rejected };
}

/**
 * 摘要的关键词：去掉空的、过长的和重复的（不区分大小写），最多留前 10 个。缺了或格式不对时没有关键词，不算不合规：
 * 关键词只是查找的辅助。
 */
function readKeywords(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const keywords: string[] = [];
	for (const item of value) {
		const keyword = typeof item === 'string' ? item.trim() : '';
		if (!keyword || keyword.length > MAX_KEYWORD_LENGTH || seen.has(keyword.toLowerCase())) continue;
		seen.add(keyword.toLowerCase());
		keywords.push(keyword);
		if (keywords.length === MAX_KEYWORDS) break;
	}
	return keywords;
}

/** 只兼容纯正整数字符串，不从其他文字中猜编号。任一编号格式无效就拒绝整项；合法数字保留出现次数。 */
function readContentNumbers(ids: unknown): Map<number, number> | undefined {
	if (!Array.isArray(ids) || !ids.length) return undefined;
	const numbers = new Map<number, number>();
	for (const id of ids) {
		const value = typeof id === 'string' ? id.trim() : id;
		const number = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
		if (!Number.isSafeInteger(number) || number <= 0) return undefined;
		numbers.set(number, (numbers.get(number) ?? 0) + 1);
	}
	return numbers;
}

type NumberProblem = 'notExist' | 'notProcessable' | 'duplicated' | 'redundant';
type OperationProblem = 'invalidOps' | 'idsNeedNumbers' | 'emptySummary';

/** 编号示例按首次出现顺序去重，实际次数单独累计，不受示例上限影响。 */
class ContextProblems {
	readonly general: string[] = [];
	private occurrences = 0;
	private readonly numbers = new Map<NumberProblem, Set<number>>();
	private readonly counts = new Map<OperationProblem, number>();

	count(kind: OperationProblem): void {
		this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1);
	}

	number(kind: NumberProblem, id: number, count = 1): void {
		this.occurrences += count;
		let ids = this.numbers.get(kind);
		if (!ids) {
			ids = new Set();
			this.numbers.set(kind, ids);
		}
		ids.add(id);
	}

	result(memoryProblems: string[], conclusion?: string) {
		const pr = compactionPrompt.problems;
		const general = conclusion ? [conclusion, ...this.general] : this.general;
		const counted = [...this.counts].map(([kind, count]) => pr[kind](count));
		const numbered = [...this.numbers].map(([kind, ids]) => {
			const examples: number[] = [];
			for (const id of ids) {
				examples.push(id);
				if (examples.length === MAX_NUMBER_EXAMPLES) break;
			}
			return { label: pr[kind](ids.size), count: ids.size, examples };
		});
		const problemLines = (limit: number) => [
			...general, ...counted,
			...numbered.map(({ label, count, examples }) => {
				const shown = examples.slice(0, limit);
				return shown.length ? label + pr.numberList(shown.join(pr.listSeparator), count - shown.length) : label;
			}),
			...memoryProblems,
		];
		const problems = problemLines(MAX_NUMBER_EXAMPLES);
		let contextCount = this.general.length + this.occurrences;
		for (const count of this.counts.values()) contextCount += count;
		const total = contextCount + memoryProblems.length;
		return {
			problems, contextInvalid: contextCount > 0, memorySkipped: memoryProblems.length > 0,
			...(numbered.length ? { problemLines } : {}),
			...(total !== problems.length ? { problemCount: total } : {}),
			omitReplay: contextCount > MAX_REPLAY_PROBLEMS,
		};
	}
}
