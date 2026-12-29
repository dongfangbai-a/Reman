import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationUsage, optimizationModel, optimizationAmounts, optimizationTotals, attemptFacts, attemptResult, currentIssueText, issueLabel, hasOptimizationSteps, optimizationStageLabel, optimizationUsage, reportedUsage, requestStatus, retryAfterHint } from './runPresentation.ts';

const usage = { successfulRequests: 10, inputTokens: 1_000_000, cachedTokens: 900_000, outputTokens: 20_000, inputReports: 10, cachedReports: 10, outputReports: 10 };

test('按成功请求逐项直显用量，区分确实为零和缺失', () => {
	assert.equal(reportedUsage(usage), '输入 1M · 缓存命中 90.0% · 输出 20k');
	assert.equal(reportedUsage({ ...usage, cachedReports: 9 }), '输入 1M · 输出 20k');
	assert.equal(reportedUsage({ ...usage, inputReports: 8, outputReports: 9 }), '已知输入 1M · 已知输出 20k');
	assert.equal(reportedUsage({ ...usage, inputReports: 0 }), '输出 20k');
	assert.equal(reportedUsage({ ...usage, inputTokens: 0, outputTokens: 0 }), '输入 0 · 输出 0');
	assert.equal(reportedUsage({ ...usage, inputReports: 0, outputReports: 0, cachedReports: 0 }), '');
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
	assert.equal(reportedUsage(summary), '已知输入 2k · 输出 0');
});

test('服务商建议时间保留秒和跨天日期，自动重试另有状态', () => {
	const now = +new Date(2026, 11, 26, 20, 0);
	assert.match(retryAfterHint(+new Date(2026, 11, 26, 23, 59, 59), now)!, /23:59:59/);
	assert.match(retryAfterHint(+new Date(2026, 11, 26, 23, 59, 59, 500), now)!, /12-27 00:00:00/);
	assert.equal(requestStatus({ requestId: 42, attempt: 2, retry: { at: now + 8000, maxRetries: 4, category: 'timeout' } }, now), '8 秒后自动重试');
	assert.equal(requestStatus({ requestId: 42, attempt: 3 }, now), '正在第 2 次重试');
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
	assert.equal(requestStatus({ requestId: 1, attempt: 1, retry: { at: 1001, maxRetries: 2, category: 'rate_limit' } }, 0), '2 秒后自动重试');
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
	assert.deepEqual(optimizationTotals(legacy.requests).summary, ['共 2 次请求', '输入合计 670,450', '输出合计 0']);
	assert.equal(hasOptimizationSteps(question), true);
	assert.deepEqual(optimizationAmounts(question), [{ text: '输入 333,437' }, { text: '输出 0' }]);
	assert.deepEqual(optimizationAmounts({ ...question, requestId: 47726, inputTokens: 336998 }), [{ text: '输入 336,998' }, { text: '输出 0' }]);
	assert.equal(optimizationStageLabel(0, question, 50019), '首次（未采用）');
	assert.equal(optimizationStageLabel(1, legacy.requests[1]!, 50019), '重试（已采用）');
});

test('单次整理不重复汇总，预计与思考明细跟随对应实报；缺失、零、失败不混用', () => {
	const first = { ...question, predictedInputTokens: 362000, inputTokens: 358900, outputTokens: 4100, reasoningTokens: 0, cachedTokens: 312000 };
	assert.deepEqual(optimizationAmounts(first), [{ text: '输入 358,900', note: '预计 362,000' }, { text: '输出 4,100', note: '含思考 0' }]);
	const one = optimizationTotals([first]);
	assert.deepEqual(one.summary, []);
	assert.equal(one.cache, '缓存命中 86.9%');
	assert.deepEqual(optimizationAmounts({ ...first, status: 'failed' }), [{ text: '预计输入 362,000' }]);
	assert.deepEqual(optimizationAmounts({ ...question, inputTokens: 0, outputTokens: null }), [{ text: '输入 0' }, { text: '输出未报告' }]);
	assert.deepEqual(optimizationAmounts({ ...question, inputTokens: null, outputTokens: null }), [{ text: '用量未报告' }]);
	assert.deepEqual(optimizationAmounts({ ...first, reasoningTokens: 5000 }).slice(1), [{ text: '输出 4,100' }, { text: '思考 5,000' }]);
});

test('缺报不合成总量，格式降级计入次数不计入成功消耗', () => {
	const partial = optimizationTotals([question, { ...question, outputTokens: null, inputTokens: 337013 }]);
	assert.deepEqual(partial.summary, ['共 2 次请求', '输入合计 670,450', '输出部分未报告']);
	assert.equal(partial.cache, undefined);
	const failed = { ...question, status: 'failed' as const, inputTokens: 500000 };
	assert.deepEqual(optimizationTotals([question, { ...question, inputTokens: null }, failed]).summary,
		['共 3 次请求（成功 2 次）', '输入部分未报告', '输出合计 0']);
	assert.deepEqual(optimizationTotals([{ ...question, formatFallbackRequestIds: [1] }]).summary, ['共 2 次请求（成功 1 次）']);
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
