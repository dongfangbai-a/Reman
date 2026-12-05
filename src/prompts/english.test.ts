import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAi, testRuntime } from '../testing.ts';
import { en } from './en.ts';
import { setPromptLanguage } from './language.ts';

/** 汉字、中文标点、全角符号：英文文案里出现任意一个都算没翻。 */
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

/** 递归收集一个对象里所有字符串（函数按常见参数调用一次取返回值）。 */
function samples(value: unknown, path = ''): { path: string; text: string }[] {
	if (typeof value === 'string') return [{ path, text: value }];
	if (typeof value === 'function') {
		let text = '';
		try {
			text = String((value as (...args: unknown[]) => unknown)('sample', 1, 2, 3, 4));
		} catch {
			return [];
		}
		return [{ path: `${path}()`, text }];
	}
	if (typeof value !== 'object' || value === null) return [];
	return Object.entries(value).flatMap(([key, item]) => samples(item, path ? `${path}.${key}` : key));
}

test('英文语言包整体没有中文（含所有函数按样例参数返回的文字）', () => {
	const leftovers = samples(en).filter(item => CJK.test(item.text));
	assert.deepEqual(leftovers.map(item => `${item.path}: ${item.text.slice(0, 60)}`), []);
});

test('en 模式下工具表没有中文：每个工具的说明、参数和返回类型都走语言包', async t => {
	const before = process.env['REMAN_PROMPT_LANG'];
	process.env['REMAN_PROMPT_LANG'] = 'en';
	try {
		const runtime = testRuntime(t, {});
		const member = addAi(runtime, 'LinZhou');
		const tools = runtime.tools.available(member.memberId);
		assert.ok(tools.length > 0);
		const texts = tools.flatMap(tool => samples({
			name: tool.name,
			description: tool.describe?.(member.memberId) ?? tool.description,
			parameters: tool.parameters,
			returns: tool.returns ?? '',
			label: '',
		}, tool.name));
		const leftovers = texts.filter(item => CJK.test(item.text));
		assert.deepEqual(leftovers.flatMap(item => (item.text.match(/[^\n]*[\u4e00-\u9fff][^\n]*/g) ?? []).slice(0, 3)), []);
		await runtime.close();
	} finally {
		if (before === undefined) delete process.env['REMAN_PROMPT_LANG'];
		else process.env['REMAN_PROMPT_LANG'] = before;
		setPromptLanguage('zh');
	}
});
