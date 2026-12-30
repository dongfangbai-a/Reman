// 批次清单决定取哪些场次。活动目录和归档目录只是查找位置，不用于推断实验条件。
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const evalDir = resolve(import.meta.dirname, '..');
export const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

export function check(ok, message) {
	if (!ok) throw new Error(message);
}

function usage(hit, miss, output) {
	for (const value of [hit, miss, output]) {
		check(value == null || (Number.isSafeInteger(value) && value >= 0), 'Token 数无效');
	}
	return { hit: hit ?? null, miss: miss ?? null, output: output ?? null };
}

function evidenceJson(path) {
	check(lstatSync(path).isFile(), '证据须为普通文件，不能是链接');
	return readJson(path);
}

// 历史补录只认登记的运行名和试次，不从证据中的路径打开数据库。
function supplementReader(base, batch) {
	let records;
	return ({ run, trial }) => {
		if (!records) {
			const list = evidenceJson(join(base, batch.timeoutUsage));
			records = new Map(list.map(r => [r.run, r]));
			check(list.length === records.size, '用量补录有重复运行');
		}
		const entry = records.get(run);
		check(entry?.trial === trial, '缺少对应试次的用量补录');
		return entry;
	};
}

function terminal(dir, run, batch, timeoutUsage) {
	const trials = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && e.name.includes('__'));
	check(trials.length === 1, `预期 1 个试次目录，找到 ${trials.length} 个`);
	const trial = trials[0].name;
	const task = trial.split('__')[0];
	const r = evidenceJson(join(dir, trial, 'result.json'));
	check(r.trial_name === trial && r.task_name === `terminal-bench/${task}`, '试次或任务与目录不符');
	check(r.source === batch.source && r.config?.agent?.model_name?.split('/').at(-1) === batch.model, '数据集或配置模型与批次不符');
	const agent = run.split('-')[0];
	const agents = { reman: 'reman-runtime', cc: 'claude-code', dsh: 'deepseek-harness' };
	check(Object.hasOwn(agents, agent) && agents[agent] === r.agent_info?.name, 'agent 与运行名不符');
	const started = Date.parse(r.agent_execution?.started_at);
	const seconds = (Date.parse(r.agent_execution?.finished_at) - started) / 1000;
	const a = r.agent_result ?? {};
	const input = a.n_input_tokens;
	const hit = a.n_cache_tokens;
	check(input == null || (Number.isSafeInteger(input) && input >= 0), '输入 Token 数无效');
	let tokens = { usageSource: 'agent_result', ...usage(hit, input == null || hit == null ? null : input - hit, a.n_output_tokens) };
	if (batch.timeoutUsage && r.exception_info?.exception_type === 'AgentTimeoutError') {
		check(agent === 'reman' && [input, hit, a.n_output_tokens].every(v => v == null), '超时补录不得覆盖已有用量');
		const entry = r.reman_usage ?? timeoutUsage({ run, trial, task, mounts: r.config.environment?.mounts, model: batch.model });
		const { completed, unreported } = entry;
		check(Number.isSafeInteger(completed) && completed > 0 && Number.isSafeInteger(unreported) && unreported >= 0, '补录请求数无效');
		tokens = { usageSource: 'model_requests', completed, unreported, ...usage(entry.hit, entry.miss, entry.output) };
		check(Number.isSafeInteger(tokens.hit) && Number.isSafeInteger(tokens.miss) && Number.isSafeInteger(tokens.output), '用量补录不完整');
	} else {
		check(r.reman_usage === undefined, '非补录试次出现额外用量');
	}
	return {
		bench: 'Terminal-Bench', task, agent, started, seconds,
		reward: r.verifier_result?.rewards?.reward, ...tokens,
		time_source: 'result.json 的 agent_execution',
		evidence: `eval/evidence/terminal-bench/${run}/${trial}/result.json`,
	};
}

function program(dir, run) {
	const r = evidenceJson(join(dir, 'run.json'));
	check(!r.dry_run && ['reman', 'cc', 'dsh'].includes(r.agent), '模拟运行或未知 agent');
	const match = /^[\w-]+__([\w.-]+)\.[\da-f]+$/i.exec(r.task);
	check(match && run.endsWith(`-${r.agent}-${r.task}`), '任务或 agent 与运行名不符');
	check(lstatSync(join(dir, r.task)).isDirectory(), '任务目录不能是链接');
	const { test_results: tests } = evidenceJson(join(dir, r.task, `${r.task}.eval.json`));
	check(Array.isArray(tests) && tests.length && tests.every(t => ['passed', 'failure', 'skipped'].includes(t.status)), '缺少判分或测试状态未知');
	const passed = tests.filter(t => t.status === 'passed').length;
	const u = r.usage ?? {};
	return {
		bench: 'ProgramBench', task: match[1], agent: r.agent,
		statuses: tests.map(t => t.status),
		reward: Number(passed === tests.length), tests_passed: passed, tests_total: tests.length,
		seconds: r.elapsed_seconds, time_source: 'run.json 的 elapsed_seconds',
		usageSource: 'run.usage', ...usage(u.cacheRead, u.input, u.output), evidence: `eval/evidence/programbench/${run}`,
	};
}

export function batchDefinition(id, base = evalDir) {
	const definitions = readJson(join(base, 'batches.json'));
	check(Object.hasOwn(definitions, id), `未知批次 ${id}；可选：${Object.keys(definitions).join('、')}`);
	const batch = definitions[id];
	const entries = readJson(join(base, 'evidence-batches.json')).batches.filter(entry => entry.batch === id);
	check(entries.length === 1, `批次 ${id} 的归档清单缺失或重复`);
	const { runs } = entries[0];
	check(Array.isArray(runs) && runs.length && new Set(runs).size === runs.length, '批次运行清单为空或有重复');
	check(runs.every(run => typeof run === 'string' && /^[\w-][\w.-]*$/.test(run)), '非法运行目录名');
	return { batch, runs };
}

export function readBatch(id, { base = evalDir, evidence, timeoutUsage } = {}) {
	const { batch, runs } = batchDefinition(id, base);
	const readTimeout = timeoutUsage ?? supplementReader(base, batch);
	const roots = [evidence ?? join(base, 'evidence')];
	const archive = join(roots[0], 'archive');
	if (!evidence && existsSync(archive)) {
		check(lstatSync(archive).isDirectory(), '归档目录不能是链接');
		for (const entry of readdirSync(archive, { withFileTypes: true })) {
			if (entry.isDirectory()) roots.push(join(archive, entry.name));
		}
	}
	const counts = { ...batch.counts };
	const benches = Object.keys(counts);
	check(benches.every(bench => ['terminal-bench', 'programbench'].includes(bench)), '批次含未知基准');
	const rows = runs.map(run => {
		const matches = [];
		for (const root of roots) {
			for (const bench of benches) {
				const dir = join(root, bench, run);
				if (existsSync(dir) && statSync(dir).isDirectory()) {
					check(lstatSync(dir).isDirectory() && lstatSync(join(root, bench)).isDirectory(), '基准或运行目录不能是链接');
					matches.push({ bench, dir });
				}
			}
		}
		check(matches.length === 1, `${run}：找到 ${matches.length} 份证据，请用 --evidence 指定唯一证据根目录`);
		const { bench, dir } = matches[0];
		counts[bench]--;
		try {
			const row = bench === 'terminal-bench' ? terminal(dir, run, batch, readTimeout) : program(dir, run);
			check(Number.isFinite(row.seconds) && row.seconds >= 0, '缺少有效用时');
			check([0, 1].includes(row.reward), '缺少判分或 reward 不属于本批次的 0/1 口径');
			return { ...row, run };
		} catch (error) {
			throw new Error(`${run}：${error instanceof SyntaxError ? '证据 JSON 无效' : error.message}`);
		}
	});
	check(Object.values(counts).every(n => n === 0), '运行数量与批次定义不符');
	return { batch, rows };
}
