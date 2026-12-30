import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ModelError, requestBody, type IModelRequest } from '../models/client.ts';
import { CacheComparisons } from './cacheComparison.ts';

const request: IModelRequest = {
	connection: { baseUrl: 'https://one.test', apiKey: 'test' },
	model: 'codex/gpt-6.2-sol', reasoningEffort: 'xhigh', promptCacheKey: 'member', input: [], tools: [],
};
const reply = { output: [], usage: undefined, responseId: 'resp_a' };

test('仅同成员、同连接支持缓存比较。缺失或非法 ID 不沿用，切换密钥或地址不向新连接透露 ID', () => {
	const cache = new CacheComparisons();
	cache.remember('a', 'p', request, reply);
	assert.equal(cache.comparison('a', 'p', request), 'resp_a');
	assert.equal(cache.comparison('b', 'p', request), undefined);
	assert.equal(cache.comparison('a', 'q', request), undefined);
	assert.equal(cache.comparison('a', 'p', { ...request, model: 'other' }), undefined);
	for (const patch of [{ baseUrl: 'https://other.test' }, { apiKey: 'other' }, { endpointMode: 'exact' as const }]) {
		assert.equal(cache.comparison('a', 'p', { ...request, connection: { ...request.connection, ...patch } }), undefined);
	}
	for (const responseId of [undefined, 'sk-secret', 'test', 'resp_test_1', 'a\nb']) {
		cache.remember('a', 'p', request, { ...reply, responseId });
		assert.equal(cache.comparison('a', 'p', request), undefined);
	}
	const other = { ...request, model: 'other' };
	cache.remember('a', 'p', other, reply);
	assert.equal(cache.comparison('a', 'p', other), undefined);
	cache.remember('a', 'p', other, { ...reply, supportsCacheComparison: true });
	assert.equal(cache.comparison('a', 'p', other), 'resp_a');
	cache.forget('a');
	assert.equal(cache.comparison('a', 'p', other), undefined);
});

test('只设置比较 ID，保持原有缓存策略。仅明确拒绝诊断参数的 HTTP 请求可降级', () => {
	const cache = new CacheComparisons();
	const comparison = { ...request, comparisonResponseId: 'resp_a' };
	const body = requestBody(request);
	assert.ok(!('prompt_cache_options' in body) && !('prompt_cache_retention' in body));
	assert.deepEqual(requestBody(comparison), { ...body, prompt_cache_options: { comparison_response_id: 'resp_a' } });
	const evidence = { source: 'sdk.http' as const, httpStatus: 400, parameter: 'prompt_cache_options.comparison_response_id' };
	for (const change of [{ httpStatus: 500 }, { parameter: 'unknown' }, { source: 'sdk.stream' as const }, { retryAllowed: false }]) {
		assert.equal(cache.rejectedParameter('p', comparison, new ModelError('error', '', { ...evidence, ...change })), false);
	}
	assert.equal(cache.rejectedParameter('p', comparison, new ModelError('error', '', evidence, { inputTokens: 300 })), false);
	assert.equal(cache.rejectedParameter('p', comparison, new ModelError('error', '', evidence)), true);
	cache.remember('a', 'p', request, reply);
	assert.equal(cache.comparison('a', 'p', request), undefined);
	assert.ok(cache.unsupported('p', request));
	assert.ok(!cache.unsupported('p', { ...request, model: 'another' }));
});
