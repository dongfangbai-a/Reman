import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyFailure, decideRetry, type FailureEvidence } from './failures.ts';

const now = Date.UTC(2026, 11, 25, 20);
const http = (httpStatus: number, fields: Partial<FailureEvidence> = {}): FailureEvidence => ({ source: 'sdk.http', httpStatus, ...fields });
const decide = (evidence: FailureEvidence, attempt = 1, sample = 0, stopped = false) => decideRetry(evidence, attempt, stopped, now, () => sample);

test('重试按结构化分类取上限，取消和禁止指示优先，类型切换不重置', () => {
	for (const [evidence, category, maxRetries] of [
		[http(400, { code: 'context_length_exceeded' }), 'input_limit', 0],
		[http(429, { code: 'insufficient_quota', retryAfter: '60' }), 'quota', 0],
		[http(429, { type: 'rate_limit_exceeded' }), 'rate_limit', 2],
		[http(429, { code: 'future_reason' }), 'unknown_rate_limit', 1],
		[http(408), 'http_timeout', 1], [http(409), 'conflict', 0], [http(409, { retryAllowed: true }), 'conflict', 1],
		[http(409, { code: 'rate_limit_exceeded' }), 'conflict', 0],
		[http(408, { code: 'rate_limit_exceeded' }), 'http_timeout', 1],
		[http(401, { retryAllowed: true }), 'client_error', 0], [http(413), 'client_error', 0], [http(422), 'client_error', 0],
		[http(503), 'server_error', 4], [{ source: 'sdk.timeout' }, 'timeout', 4], [{ source: 'sdk.connection' }, 'network', 4],
		[{ source: 'stream.interrupted', httpStatus: 200 }, 'stream_interrupted', 4], [{ source: 'event.error', httpStatus: 200 }, 'stream_failure', 4],
	] as const) {
		assert.equal(classifyFailure(evidence).category, category);
		assert.equal(classifyFailure(evidence).maxRetries, maxRetries);
		assert.equal(decide(evidence, maxRetries + 1).nextAt, undefined);
	}
	assert.equal(decide(http(503), 1).waitMs, 4000);
	assert.equal(decide(http(429), 2).reason, 'exhausted');
	assert.equal(decide(http(400, { code: 'context_length_exceeded' }), 2).reason, 'input_limit');
	assert.equal(decide(http(503, { retryAllowed: false })).reason, 'forbidden');
	assert.equal(decide(http(503, { retryAllowed: false }), 1, 0, true).reason, 'stopped');
});

test('Retry-After 的秒数、日期和无效值，60 秒边界，正向抖动', () => {
	const wait = (retryAfter: string, sample = 0) => decide(http(503, { retryAfter }), 1, sample);
	assert.equal(wait('8').nextAt, now + 8000);
	assert.equal(wait(new Date(now + 12_000).toUTCString()).waitMs, 12_000);
	for (const value of ['invalid', '1.5', '2e3', '', new Date(now - 1000).toUTCString()]) assert.equal(wait(value).waitMs, 4000);
	assert.equal(wait('Fri Dec 25 20:00:15 2026').waitMs, 15_000);
	assert.equal(wait('Friday, 25-Dec-26 20:00:15 GMT').waitMs, 15_000);
	assert.equal(wait('Mon, 31 Feb 2027 00:00:01 GMT').waitMs, 4000);
	assert.equal(wait('Thu Dec 25 20:00:15 2026').waitMs, 4000);
	assert.equal(wait('60', 0.9).waitMs, 60_000);
	assert.equal(wait('59', 0.5).waitMs, 59_200);
	assert.equal(wait('59', 0).waitMs, 59_000);
	assert.equal(wait('61').reason, 'wait_too_long');
	assert.equal(wait('61').retryAfterAt, now + 61_000);
	assert.equal(wait('9'.repeat(150)).reason, 'wait_too_long');
	assert.equal(decide(http(503, { retryAfter: '61' }), 5).reason, 'exhausted');
	assert.equal(decide(http(429, { code: 'insufficient_quota', retryAfter: '61' })).reason, 'quota');
	assert.equal(decide(http(429)).waitMs, 8000);
	assert.deepEqual([1, 2, 3, 4].map(attempt => decide(http(503), attempt).waitMs), [4000, 8000, 16000, 32000]);
});
