import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationUsage, optimizationModel, optimizationAmounts, optimizationTotals, attemptFacts, attemptResult, currentIssueText, issueLabel, hasOptimizationSteps, numberCorrectionText, optimizationStageLabel, optimizationUsage, hasCacheWrites, usageDetails, usageMetrics, retryAfterHint } from './runPresentation.ts';

const usage = { successfulRequests: 10, inputTokens: 1_000_000, cachedTokens: 900_000, outputTokens: 20_000, inputReports: 10, cachedReports: 10, outputReports: 10 };

test('图标概览保留精确读屏说明；缺报和明确的零不同，覆盖不全时不展示缓存命中率', () => {
	assert.deepEqual(usageMetrics(usage), [
		{ kind: 'input', text: '1M', title: '输入 1,000,000 tokens' },
		{ kind: 'cache', text: '90.0%', title: '缓存命中 90.0% · 900,000 tokens' },
		{ kind: 'output', text: '20k', title: '输出 20,000 tokens' },
	]);
	assert.deepEqual(usageMetrics({ ...usage, cachedReports: 9 }).map(x => x.kind), ['input', 'output']);
	assert.deepEqual(usageMetrics({ ...usage, inputReports: 8, outputReports: 9 }).map(x => x.title), ['已知输入 1,000,000 tokens（8/10 次）', '已知输出 20,000 tokens（9/10 次）']);
	assert.deepEqual(usageMetrics({ ...usage, inputReports: 0 }).map(x => x.kind), ['output']);
	assert.deepEqual(usageMetrics({ ...usage, inputTokens: 0, outputTokens: 0 }).map(x => x.text), ['0', '0']);
	assert.deepEqual(usageMetrics({ ...usage, inputReports: 0, outputReports: 0, cachedReports: 0 }), []);
});

test('时间加权的平均速度使用有效样本而不是全部输出；无样本不展示，慢速不显示成零', () => {
	const outputSpeed = { outputTokens: 2700, durationMs: 46000, requests: 3 };
	assert.deepEqual(usageMetrics({ ...usage, outputSpeed }).at(-1), {
		kind: 'speed', text: '58.7 t/s', title: '平均输出速度 58.7 t/s（含思考） · 3/10 次成功请求 · 2,700 tokens / 46 秒',
	});
	assert.deepEqual(usageMetrics({ ...usage, outputSpeed: { ...outputSpeed, durationMs: 0 } }), usageMetrics(usage));
	assert.equal(usageMetrics({ ...usage, outputSpeed: { ...outputSpeed, outputTokens: 1 } }).at(-1)?.text, '<0.1 t/s');
});

test('展开用量只补充耗时，保留精确数字和命中提示，不重复速度、读取、普通输入或零写入', () => {
	const run = { ...usage, cacheWriteReports: 10, cacheWriteTokens: 0, plainInputTokens: 100_000, plainInputReports: 10,
		outputSpeed: { outputTokens: 20000, durationMs: 43200, requests: 10 } };
	const { amounts, extra } = usageDetails(run);
	assert.equal(hasCacheWrites(run), false);
	assert.deepEqual(amounts.map(item => [item.kind, item.text]), [['input', '1,000,000'], ['cache', '90.0%'], ['output', '20,000']]);
	assert.equal(amounts[1]?.title, '缓存命中 90.0% · 900,000 tokens');
	assert.deepEqual(extra, [{ kind: 'duration', text: '43.2 秒', title: '输出耗时 43.2 秒 · 计时输出 20,000 tokens（含思考）' }]);
});

test('展开用量按各项实报标明部分覆盖；分档可以单独出现，不推断写入合计', () => {
	const run = { ...usage, cachedReports: 9, outputReports: 8, outputSpeed: { outputTokens: 2700, durationMs: 46000, requests: 3 },
		cacheWrite30mTokens: 1024, cacheWrite30mReports: 4, cacheWrite12hTokens: 2000, cacheWrite12hReports: 10 };
	assert.equal(hasCacheWrites(run), true);
	const { amounts, extra } = usageDetails(run);
	assert.deepEqual(amounts.map(item => item.text), ['1,000,000', '已知 20,000']);
	assert.equal(amounts[1]?.title, '已知输出 20,000 tokens（8/10 次）');
	assert.deepEqual(extra.map(item => [item.kind, item.text]), [['duration', '46 秒（3/10 次）'], ['cacheWrite30m', '30m 已知 1,024（4/10 次）'], ['cacheWrite12h', '12h 2,000']]);
	assert.match(extra[0]!.title, /2,700 tokens/);
});

test('旧记录不补速度，零输入和零输出仍展示；只报告缓存写入时也能展开', () => {
	assert.deepEqual(usageDetails(usage).extra, []);
	assert.deepEqual(usageDetails({ ...usage, inputTokens: 0, outputTokens: 0 }).amounts.map(item => item.text), ['0', '0']);
	const run = { ...usage, inputReports: 0, outputReports: 0, cachedReports: 0, cacheWriteTokens: 15, cacheWriteReports: 10 };
	assert.equal(hasCacheWrites(run), true);
	assert.deepEqual(usageDetails(run), { amounts: [], extra: [{ kind: 'cacheWrite', text: '15', title: '缓存写入 15 tokens' }] });
	assert.equal(hasCacheWrites({ ...run, cacheWriteReports: 0 }), false);
	assert.deepEqual(usageDetails({ ...run, cacheWriteReports: 0 }), { amounts: [], extra: [] });
});

test('整理只汇总有计时和输出的成功请求；思考已含在输出里，未采用的成功方案也计入', () => {
	const { totals, metrics } = optimizationTotals([
		{ ...question, outputTokens: 100, reasoningTokens: 80, outputDurationMs: 1000 },
		{ ...question, outputTokens: 2000, outputDurationMs: 40000 },
		{ ...question, outputTokens: 600, outputDurationMs: 5000 },
		{ ...question, outputTokens: 300 }, { ...question, outputTokens: null, outputDurationMs: 1000 },
		{ ...question, outputTokens: 800, outputDurationMs: 2000, status: 'failed' },
	]);
	assert.equal(totals.outputTokens, 3000);
	assert.deepEqual(totals.outputSpeed, { outputTokens: 2700, durationMs: 46000, requests: 3 });
	assert.equal(metrics.at(-1)?.text, '58.7 t/s');
});

test('整理的失败、停下、格式降级与未返回项独立于成功方案', () => {
	const base = { requestId: 2, reasoning: '', output: '', problems: [], retries: [], inputTokens: 2000, cachedTokens: 1800, outputTokens: 0 };
	const summary = optimizationUsage([
		{ ...base, formatFallbackRequestIds: [1], formatFallbackUsage: [{ inputTokens: 50_000 }] },
		{ ...base, requestId: 3, status: 'completed', inputTokens: null },
		{ ...base, requestId: 4, status: 'failed', inputTokens: 100_000 },
		{ ...base, requestId: 5, status: 'stopped' },
		{ ...base, requestId: 6, output: null },
	]);
	assert.equal(summary.successfulRequests, 2);
	assert.deepEqual(usageMetrics(summary).map(x => x.text), ['已知 2k', '0']);
});

test('整理重试图标累计自动重试，不把重新提问或兼容回退本身当成自动重试', () => {
	assert.equal(optimizationTotals([{ ...question, formatFallbackRequestIds: [3] }, question]).retries, 0);
	assert.equal(optimizationTotals([{ ...question, automaticRetries: 1 }, { ...question, status: 'failed', automaticRetries: 2 }]).retries, 3);
});

test('服务商建议时间保留秒和跨天日期', () => {
	const now = +new Date(2026, 11, 26, 20, 0);
	assert.match(retryAfterHint(+new Date(2026, 11, 26, 23, 59, 59), now)!, /23:59:59/);
	assert.match(retryAfterHint(+new Date(2026, 11, 26, 23, 59, 59, 500), now)!, /12-27 00:00:00/);
	assert.match(currentIssueText('interrupted', { code: 'result_unknown' }, true), /重复发送/);
	assert.match(currentIssueText('failed', { code: 'compaction_budget' }, true), /换用支持更长输入/);
});

test('尝试经过使用短分类，普通 429 不推断限流或额度不足', () => {
	const failed = { status: 'failed', evidence: { source: 'sdk.http', httpStatus: 429 } } as const;
	assert.equal(attemptResult({ ...failed, category: 'rate_limit' }), '限流');
	assert.equal(attemptResult({ ...failed, category: 'unknown_rate_limit' }), '请求受限');
	assert.equal(attemptResult({ ...failed, category: 'quota' }), '额度不足');
	assert.equal(attemptResult({ ...failed, category: 'unknown' }), '失败');
	assert.equal(attemptResult({ ...failed, category: 'timeout' }), '连接超时');
	assert.equal(attemptResult({ ...failed, category: 'http_timeout' }), '请求超时');
	assert.equal(attemptResult({ ...failed, category: 'stream_interrupted' }), '流式中断');
	assert.equal(attemptResult({ ...failed, category: 'rate_limit', status: 'completed' }), '成功');
	assert.equal(attemptResult({ ...failed, category: null, status: 'interrupted' }), '结果未确认');
	assert.equal(attemptResult({ status: 'failed', category: 'client_error', evidence: { source: 'sdk.http', httpStatus: 401 } }), '认证失败');
	assert.equal(attemptResult({ status: 'failed', category: 'client_error', evidence: { source: 'sdk.http', httpStatus: 403 } }), '权限不足');
	assert.equal(issueLabel({ category: 'unknown' }), undefined);
});

test('服务商请求和响应编号仅供复制，保留可见的响应状态、错误码和类型', () => {
	const requestId = `req_${'a'.repeat(92)}`;
	const responseId = `resp_${'b'.repeat(91)}`;
	assert.deepEqual(attemptFacts({ source: 'sdk.http', httpStatus: 429, upstreamStatus: 503, code: 'rate_limit_exceeded', type: 'error', requestId, responseId }), {
		facts: [['响应状态', 'HTTP 429'], ['上游报告', 'HTTP 503'], ['错误码', 'rate_limit_exceeded'], ['错误类型', 'error']],
		copyOnly: [['服务商请求 ID', requestId], ['服务商响应 ID', responseId]],
	});
});

test('网络异常只显示已观测到的阶段，不把发送完成当作上游执行或对缺失字段作推断', () => {
	assert.deepEqual(attemptFacts({ source: 'sdk.connection', transport: { requestBodySent: true, transportErrorCode: 'ECONNRESET' } }).facts,
		[['网络错误码', 'ECONNRESET'], ['最后观测阶段', '已发完请求正文']]);
	assert.deepEqual(attemptFacts({ source: 'stream.interrupted', requestId: 'req_one', transport: {
		connectionReused: true, outputStarted: true, responseHeadersReceived: true, firstResponseMs: 0,
	} }), { facts: [['最后观测阶段', '已开始输出'], ['连接', '复用'], ['收到响应头用时', '0 ms']], copyOnly: [['服务商请求 ID', 'req_one']] });
});

test('仅有服务商编号时没有展示字段，缺失的编号不补值', () => {
	assert.deepEqual(attemptFacts({ source: 'sdk.http', requestId: 'req_one' }), { facts: [], copyOnly: [['服务商请求 ID', 'req_one']] });
	assert.deepEqual(attemptFacts({ source: 'response.failed', responseId: 'resp_only' }), { facts: [], copyOnly: [['服务商响应 ID', 'resp_only']] });
	assert.deepEqual(attemptFacts(null), { facts: [], copyOnly: [] });
});

test('顶部提示只说明当前问题，保留等待建议和结果不明时的重发风险', () => {
	assert.equal(currentIssueText('failed', { category: 'rate_limit', automaticRetries: 2, retryReason: 'exhausted' }, true), '模型服务限流，请稍后重试。');
	assert.equal(currentIssueText('failed', { category: 'unknown_rate_limit' }, false), '请求受限。');
	assert.equal(currentIssueText('failed', { category: 'quota' }, true), '额度不足，请检查账户或切换模型。');
	assert.match(currentIssueText('failed', { category: 'rate_limit' }, true, null), /限流.*已停止自动重试/);
	assert.equal(currentIssueText('interrupted', { code: 'result_unknown' }, false), '上次请求结果未确认。');
});

test('整理校验单列自动修正次数，展示覆盖关系，兼容无修正的历史记录', () => {
	assert.equal(numberCorrectionText(undefined), undefined);
	assert.equal(numberCorrectionText([]), undefined);
	assert.equal(numberCorrectionText([
		{ kind: 'covered', number: 14, group: 11 }, { kind: 'missing', number: 99 }, { kind: 'duplicate', number: 23 },
	]), '校验时自动修正 3 处编号：14 已由 11 覆盖；忽略不存在的编号 99；去掉重复编号 23');
});

test('整理方案按初次和重新整理标示，只有失败事实的空方案不展开一块', () => {
	const first = { requestId: 2, reasoning: '', output: '{}', problems: [], retries: [], inputTokens: null, cachedTokens: null, outputTokens: null, formatFallbackRequestIds: [1] };
	const failed = { ...first, requestId: 3, output: null, status: 'failed' as const, formatFallbackRequestIds: [], error: '整理请求失败' };
	assert.equal(hasOptimizationSteps(first), true);
	assert.equal(hasOptimizationSteps(failed), false);
	assert.equal(optimizationStageLabel(0, first, 2), '首次（已采用）');
	assert.equal(optimizationStageLabel(1, failed, 2), '重试（失败）');
});


const question = { requestId: 50018, status: 'completed' as const, reasoning: '', output: null, problems: [], retries: [], inputTokens: 333437, cachedTokens: null, outputTokens: 0 };
const legacy = { trigger: 'manual' as const, status: 'completed' as const, error: null, startedAt: 1, endedAt: 2,
	estimate: { before: 641488, after: 39551 }, requests: [question, { ...question, requestId: 50019, inputTokens: 337013 }] };

test('旧卡片不在标题里展示粗估，两次请求只在合计相加，无正文也能查看用量', () => {
	for (const before of [642338, 641488, 1117561]) {
		const data = conversationUsage({ ...legacy, estimate: { before, after: 44000 } });
		assert.equal(data.title, undefined);
		assert.equal(data.before, undefined);
		assert.equal(data.after, undefined);
	}
	assert.deepEqual(optimizationTotals(legacy.requests).summary, [{ text: '共 2 次请求' }, { kind: 'input', text: '670,450' }, { kind: 'output', text: '0' }]);
	assert.equal(hasOptimizationSteps(question), true);
	assert.deepEqual(optimizationAmounts(question), [{ kind: 'input', text: '333,437' }, { kind: 'output', text: '0' }]);
	assert.deepEqual(optimizationAmounts({ ...question, requestId: 47726, inputTokens: 336998 }), [{ kind: 'input', text: '336,998' }, { kind: 'output', text: '0' }]);
	assert.equal(optimizationStageLabel(0, question, 50019), '首次（未采用）');
	assert.equal(optimizationStageLabel(1, legacy.requests[1]!, 50019), '重试（已采用）');
});

test('单次整理不重复汇总，预计与思考明细跟随对应实报；缺失、零、失败不混用', () => {
	const first = { ...question, predictedInputTokens: 362000, inputTokens: 358900, outputTokens: 4100, reasoningTokens: 0, cachedTokens: 312000 };
	assert.deepEqual(optimizationAmounts(first), [{ kind: 'input', text: '358,900', note: '预计 362,000' }, { kind: 'output', text: '4,100', note: '含思考 0' }]);
	const one = optimizationTotals([first]);
	assert.deepEqual(one.summary, []);
	assert.equal(one.metrics.find(item => item.kind === 'cache')?.text, '86.9%');
	assert.deepEqual(optimizationAmounts({ ...first, status: 'failed' }), [{ text: '预计输入 362,000' }]);
	assert.deepEqual(optimizationAmounts({ ...question, inputTokens: 0, outputTokens: null }), [{ kind: 'input', text: '0' }, { text: '输出未报告' }]);
	assert.deepEqual(optimizationAmounts({ ...question, inputTokens: null, outputTokens: null }), [{ text: '用量未报告' }]);
	assert.deepEqual(optimizationAmounts({ ...first, reasoningTokens: 5000 }).slice(1), [{ kind: 'output', text: '4,100' }, { text: '思考 5,000' }]);
});

test('缺报不合成总量，格式降级计入次数不计入成功消耗', () => {
	const partial = optimizationTotals([question, { ...question, outputTokens: null, inputTokens: 337013 }]);
	assert.deepEqual(partial.summary, [{ text: '共 2 次请求' }, { kind: 'input', text: '670,450' }, { text: '输出部分未报告' }]);
	assert.ok(!partial.metrics.some(item => item.kind === 'cache'));
	const failed = { ...question, status: 'failed' as const, inputTokens: 500000 };
	assert.deepEqual(optimizationTotals([question, { ...question, inputTokens: null }, failed]).summary,
		[{ text: '共 3 次请求（成功 2 次）' }, { text: '输入部分未报告' }, { kind: 'output', text: '0' }]);
	assert.deepEqual(optimizationTotals([{ ...question, formatFallbackRequestIds: [1] }]).summary, [{ text: '共 2 次请求（成功 1 次）' }]);
	assert.deepEqual(optimizationTotals([]).summary, []);
});

const before = { provider: 'test', model: 'a', basis: 'anchor' as const, window: 512000, estimatedTokens: 360000 };
const after = { ...before, estimatedTokens: 42000 };
const record = { ...legacy, trigger: 'before_request' as const, contextUsage: { before, after } };

test('仅对成功且可比的对话占用显示箭头；切换模型或窗口后只显示整理后占用', () => {
	const shown = conversationUsage(record);
	assert.equal(shown.title, '360k → 42k');
	assert.equal(shown.trigger, '自动整理（70%）');
	assert.equal(shown.reason, '自动整理线 358,400（70%）');
	for (const status of ['failed', 'stopped'] as const) assert.equal(conversationUsage({ ...record, status }).title, undefined);
	for (const changed of [{ model: 'b' }, { provider: 'p' }, { window: 128000 }]) {
		const next = { ...after, ...changed };
		const switched = conversationUsage({ ...record, contextUsage: { before, after: next } });
		assert.equal(switched.comparable, false);
		assert.equal(switched.title, '42k');
		assert.equal(switched.after, next);
	}
});

test('部分整理标注范围而非轮数，采用的实际请求模型优先；手动、空闲和防超限不冒充七成', () => {
	const target = { provider: 'demo', model: 'Astra', window: 128000 };
	const partial = { ...record, partialTokens: 58000, appliedRequestId: question.requestId,
		compactionModel: { ...target, model: 'Other', source: 'custom' as const, reasoning: 'high' },
		requests: [{ ...question, target }, { ...question, requestId: 50019, target: { ...target, model: 'Sol' } }] };
	assert.equal(optimizationModel(partial), target);
	assert.equal(optimizationModel({ ...partial, appliedRequestId: 50019 })?.model, 'Sol');
	assert.equal(optimizationModel({ ...partial, requests: legacy.requests })?.model, 'Other');
	assert.equal(conversationUsage({ ...partial, trigger: 'manual' }).trigger, '手动 · 部分整理');
	assert.equal(conversationUsage({ ...partial, trigger: 'idle' }).trigger, '空闲 · 部分整理');
	for (const trigger of ['manual', 'idle'] as const) assert.equal(conversationUsage({ ...record, trigger }).reason, undefined);
	const blocked = conversationUsage({ ...record, contextUsage: { before: { ...before, estimatedTokens: 250000, budgetTokens: 520000 }, after: null } });
	assert.equal(blocked.trigger, '自动整理（防超限）');
	assert.equal(blocked.reason, '装载预算 520,000 超过窗口');
	assert.equal(blocked.title, undefined);
});
