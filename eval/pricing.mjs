// 按模型算一次试次花多少钱。
//
//   import { costOf, priceOf } from './pricing.mjs';
//   costOf('deepseek-flash', { input, cached, output })   // → { hit, miss, output, total } 或 null
//
// 临时估算用 eval/pricing.json；正式批次的 report 和 collect-results 使用 batches.json 的价格快照。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const CONFIG = join(import.meta.dirname, 'pricing.json');

/** 读配置：currency、unit、default、models。文件很小，每次现读，不缓存。 */
export function pricingConfig() {
	const config = JSON.parse(readFileSync(CONFIG, 'utf8'));
	if (!config.models || typeof config.models !== 'object') throw new Error('pricing.json 里没有 models');
	return config;
}

/** 某个模型的价格；没配过返回 null（不要默默按别的模型算）。 */
export function priceOf(model) {
	const config = pricingConfig();
	return Object.hasOwn(config.models, model) ? config.models[model] : null;
}

/**
 * 一次试次的费用，拆成三块。usage 里的 input 是累计输入（含缓存命中的部分），cached 是其中命中的。
 * 配置里没有这个模型、或者没有用量时返回 null，让调用方显示「—」而不是算出个假数。
 */
export function costOf(model, usage) {
	const config = pricingConfig();
	const price = config.models[model];
	const unit = config.unit;
	if (!price || ![price.hit, price.miss, price.output].every(n => Number.isFinite(n) && n >= 0)
		|| !Number.isFinite(unit) || unit <= 0 || !usage || ![usage.input, usage.cached, usage.output].every(n => Number.isSafeInteger(n) && n >= 0)
		|| usage.cached > usage.input) return null;
	const hitTokens = usage.cached;
	const missTokens = usage.input - hitTokens;
	const outputTokens = usage.output;
	const hit = (hitTokens / unit) * price.hit;
	const miss = (missTokens / unit) * price.miss;
	const output = (outputTokens / unit) * price.output;
	return { hit, miss, output, total: hit + miss + output };
}
