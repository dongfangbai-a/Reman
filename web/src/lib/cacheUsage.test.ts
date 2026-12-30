import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cacheFacts, cacheLossDetails } from './cacheUsage.ts';

test('缓存读写明细区分缺报、明确为零和部分覆盖', () => {
	assert.deepEqual(cacheFacts({ cachedTokens: 30, cachedReports: 1 }, 2), []);
	assert.deepEqual(cacheFacts({ cachedTokens: 30, cachedReports: 2, cacheWriteTokens: 0, cacheWriteReports: 1,
		cacheWrite12hTokens: 0, cacheWrite12hReports: 1, plainInputTokens: 60, plainInputReports: 1 }, 2), [
		['缓存读取', '30'], ['缓存写入', '已知 0（1/2 次）'], ['12 小时写入', '已知 0（1/2 次）'], ['普通输入', '已知 60（1/2 次）'],
	]);
	assert.deepEqual(cacheFacts({ cacheWrite30mTokens: 30 }), [['30 分钟写入', '30']]);
	assert.deepEqual(cacheFacts({ cachedTokens: 0, cachedReports: 0, cacheWriteTokens: 7, cacheWriteReports: 1 }, 1), [['缓存写入', '7']]);
	assert.deepEqual(cacheFacts({ cachedTokens: 0, cachedReports: 1, cacheWriteTokens: 7, cacheWriteReports: 1 }, 1), [['缓存读取', '0'], ['缓存写入', '7']]);
});

test('缓存损失区分上次可复用量与本次估计，缺失的数字或原因单独省略', () => {
	assert.deepEqual(cacheLossDetails({ type: 'cache_miss', reason: 'text_format_changed', reusableTokens: 80000, missedTokens: 79000 }), {
		previous: '上次可复用 80,000 Token', current: '本次预计损失 79,000 Token', reason: '本次整理与上次对话要求的输出格式不同',
	});
	assert.deepEqual(cacheLossDetails({ type: 'cache_miss', reason: 'tools_changed' }), { reason: '可用工具或工具定义发生变化' });
	assert.deepEqual(cacheLossDetails({ type: 'cache_miss', missedTokens: 0 }), { current: '本次预计损失 0 Token' });
	assert.deepEqual(cacheLossDetails({ type: 'cache_miss', reusableTokens: 900 }), { previous: '上次可复用 900 Token' });
});

test('正常命中、缺少诊断和没有有效明细的未命中均不额外显示', () => {
	assert.deepEqual(cacheLossDetails(), {});
	assert.deepEqual(cacheLossDetails({ type: 'cache_miss' }), {});
	for (const type of ['cache_hit', 'unsupported', 'comparison_response_not_found', 'unavailable', 'not_reported'] as const) {
		assert.deepEqual(cacheLossDetails({ type, missedTokens: 10, reason: 'input_changed' }), {});
	}
});
