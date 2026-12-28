import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attemptFacts, attemptResult, currentIssueText, issueLabel, hasOptimizationSteps, optimizationStageLabel, optimizationUsage, reportedUsage, requestStatus, retryAfterHint } from './runPresentation.ts';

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
	assert.equal(optimizationStageLabel(0, first, 2), '首次整理 · 已采用');
	assert.equal(optimizationStageLabel(1, failed, 2), '重新整理 · 未成功');
});
