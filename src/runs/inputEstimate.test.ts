import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type IUnitShape, userMessage } from './context.ts';
import { projectInput, replayKey, retainedTokens } from './inputEstimate.ts';
import { ESTIMATE_VERSION, estimateTokens, fingerprint, replayUsage, unitTokens } from './tokens.ts';

function unit(id: number, input: object[], requestId: number | null = null, reasoningTokens?: number): IUnitShape {
	const kind = requestId === null ? 'incoming' : 'request';
	return { kind, number: id, itemIds: [id], requestId, tokens: unitTokens(kind, true, input, false, undefined, replayUsage(reasoningTokens, undefined)) };
}

const original = [unit(10, [userMessage('旧内容')]), unit(14, [userMessage('相同内容')]), unit(13, [userMessage('相同内容')])];
const proof = {
	version: ESTIMATE_VERSION, attempt: 1, requestId: 55, scope: '', fixed: '', actual: 345_292,
	raw: 634_208 + original.reduce((value, unit) => value + unit.tokens.other, 0),
	units: original.map(unit => [replayKey(unit), unit.tokens.digest] as const),
};

test('同一实报只覆盖实际有序前缀，重复、改写、重排不能误命中', () => {
	assert.equal(projectInput(634_208, original, proof).measured.tokens, 345_292);
	const tail = unit(15, [userMessage('相同内容')]);
	assert.equal(projectInput(634_208, [...original, tail], proof).measured.tokens, 345_292 + tail.tokens.other);
	for (const items of [[...original].reverse(), [...original, original[1]!], [unit(10, [userMessage('新内容')]), ...original.slice(1)]]) {
		const projection = projectInput(634_208, items, proof);
		assert.equal(projection.measured.basis, 'estimate');
		assert.equal(projection.measured.tokens, projection.raw);
	}
});

test('完整输出替代只计一次，编号、工具结果和未读另算；缺项不使用输出实报', () => {
	const call = { type: 'function_call', name: 'echo', arguments: '{}', call_id: 'id' };
	const output = [{ type: 'reasoning', encrypted_content: 'x'.repeat(80_000) }, call];
	const anchor = { ...proof, output: { tokens: 584, digest: fingerprint(output) } };
	const number = userMessage('[content 15]');
	const result = { type: 'function_call_output', call_id: 'id', output: 'done' };
	const incoming = unit(18, [userMessage('群消息')]);
	const predict = (items: object[]) => projectInput(634_208, [...original, unit(15, [number, ...items, result], 55), incoming], anchor).measured.tokens;
	const base = 345_292 + estimateTokens([number, result]) + incoming.tokens.other;
	assert.equal(predict(output), base + 584);
	assert.equal(predict([call]), base + estimateTokens([call]));
	assert.equal(predict([...output].reverse()), base + estimateTokens(output));
});

test('同一请求组删掉首项思考后，即使首个编号变化，也必须识别为改写而非新尾部', () => {
	const text = { type: 'message', role: 'assistant', content: '答复' };
	const both = { ...unit(21, [{ type: 'reasoning', encrypted_content: 'x'.repeat(200) }, text], 60), itemIds: [21, 22] };
	const edited = unit(22, [text], 60);
	const prior = { ...proof, units: [[replayKey(both), both.tokens.digest] as const], raw: 90 + both.tokens.other + both.tokens.thinking, actual: 100 };
	const result = projectInput(90, [edited], prior);
	assert.equal(result.measured.reason, 'unverified');
	assert.equal(result.measured.tokens, 90 + estimateTokens([text]));
});

test('局部保护候选：只对保留的旧内容补一次低估量，不封顶新增内容', () => {
	for (const [raw, actual, kept, extra, expected] of [
		[500, 100, 100, 0, 100], [500, 100, 350, 10, 110], [200, 250, 100, 10, 160],
		[500, 100, 500, 200, 300], [200, 250, 0, 10, 10],
	] as const) assert.equal(retainedTokens(actual, raw, kept) + extra, expected);
});

test('局部保护候选反例：同一总量和相同保留粗估可能同时对应高估和低估', () => {
	// 上游只报整包 100K。删去 450K 粗估后，剩下的 50K 可能是免费思考，也可能是高密度正文。
	const prediction = retainedTokens(100_000, 500_000, 50_000);
	assert.equal(prediction, 50_000);
	assert.ok(prediction > 10_000); // 删掉的主要是正文：实际只剩 10K。
	assert.ok(prediction < 90_000); // 删掉的主要是思考：实际仍有 90K。
});

test('仅对能证明保留的范围局部封顶，独立计算新增项', () => {
	const removed = projectInput(634_208, original.slice(1), proof);
	assert.equal(removed.measured.basis, 'scaled');
	assert.notEqual(removed.measured.tokens, removed.raw);
	assert.equal(removed.measured.tokens, retainedTokens(proof.actual, proof.raw, removed.raw));
});

test('同证据反例：250K 预计输入不能作为放行依据；预算拦住 510K，而不是改写占用', () => {
	const text = (id: number, bytes: number) => unit(id, [userMessage('x'.repeat(4 * (bytes - 4)))]);
	const output = unit(1, [userMessage('1'), { type: 'reasoning', summary: [{ type: 'summary_text', text: 'x'.repeat(260000 * 4) }] },
		{ type: 'message', content: 'x'.repeat(39984) }], 50);
	const dropped = text(2, 290000), extra = text(3, 200000);
	const anchor = { ...proof, actual: 330000, raw: 600000, replacements: new Map([[50, 10000]]),
		units: [output, dropped].map(u => [replayKey(u), u.tokens.digest] as const) };
	const terms = projectInput(39995, [output, extra], anchor);
	assert.equal(terms.measured.tokens, 250000);
	assert.equal(terms.measured.budget, 510000);
	const full = projectInput(39995, [output, dropped], anchor);
	assert.equal(full.measured.tokens, 330000);
	assert.equal(full.measured.budget, 330000);
});


test('原问题回归：旧非思考下限越过 512K 七成线；相同前缀只估未覆盖项', () => {
	const old = Math.max(Math.round(642338 * 345292 / 634208), 642338 - 283843);
	assert.equal(old, 358495);
	assert.equal(old - 512000 * 0.7, 95);
	const covered = Array.from({ length: 605 }, (_, i) => unit(i + 1, [userMessage('已覆盖的文字')]));
	const anchor = { ...proof, units: covered.map(u => [replayKey(u), u.tokens.digest] as const), raw: 634208 };
	const tail = unit(700, [userMessage('x'.repeat(4 * (8130 - 4)))]);
	const fixed = anchor.raw - covered.reduce((n, u) => n + u.tokens.other, 0);
	const result = projectInput(fixed, [...covered, tail], anchor);
	assert.equal(result.raw, 642338);
	assert.equal(result.measured.tokens, 353422);
	assert.ok(result.measured.tokens < 512000 * 0.7);
});

test('无图长思考、低估补差及历史向上替代，未实报的新增消息不折算', () => {
	const group = (n: number, raw: number) => unit(n, [userMessage('1'), { type: 'reasoning', encrypted_content: 'cipher' }], n, raw);
	const extra = unit(200, [userMessage('x'.repeat(4 * (10000 - 4)))]);
	for (const [raw, actual, k, size, o, expected] of [[200000,250000,100000,60000,20000,120000],
		[300000,200000,80000,20000,30000,100000]] as const) {
		const output = group(1, size);
		const anchor = { ...proof, actual, raw, retained: true, units: [[replayKey(output), output.tokens.digest] as const], replacements: new Map([[1,o]]) };
		const result = projectInput(k - size - 5, [output, extra], anchor);
		assert.equal(result.measured.tokens, expected);
		assert.ok(result.measured.budget >= expected);
	}
	const long = group(10, 800000);
	const anchor = { ...proof, actual: 334746, raw: 1117024, units: [[replayKey(long), long.tokens.digest] as const] };
	const request = projectInput(317019, [long, unit(11, [userMessage('a'.repeat(9144))])], anchor);
	assert.equal(request.raw, 1119314);
	assert.equal(request.measured.tokens, 337036);
	assert.equal(request.measured.budget, 337036);
	assert.equal(request.measured.tokens - 336998, 38);
});

test('最新输出生成与回放不对称，未覆盖组单独留出空间；窗口等于预算才可发送', () => {
	const generated = [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'x'.repeat(260000 * 4) }] }, { type: 'message', content: 'x'.repeat(39984) }];
	const last = unit(1, [userMessage('1'), ...generated], 55);
	const tail = unit(2, [userMessage('x'.repeat(4 * (200000 - 4)))]);
	for (const reported of [10000, 140000, 270000]) {
		const anchor = { ...proof, actual: 39995, raw: 39995, units: [], output: { tokens: reported, digest: fingerprint(generated) } };
		const result = projectInput(39995, [last, tail], anchor);
		assert.equal(result.measured.tokens, 240000 + reported);
		assert.equal(result.measured.budget, 510000);
		for (const replay of [10000, 140000, 270000]) {
			const real = 240000 + replay;
			for (const w of [499999, 500000, 509999, 510000, 510001]) if (result.measured.budget <= w) assert.ok(real <= w);
		}
	}
});


test('不同历史输出的替代方向相反时，装载预算不相互抵消，也不重复补差', () => {
	const group = (id: number, raw: number) => unit(id, [userMessage('1'), { type: 'message', content: 'x'.repeat((raw - 4) * 4) }], id);
	const groups = [group(1, 10000), group(2, 100000)];
	const anchor = { ...proof, actual: 300000, raw: 280000, retained: true, units: groups.map(u => [replayKey(u), u.tokens.digest] as const),
		replacements: new Map([[1,100000], [2,10000]]) };
	const terms = projectInput(39990, groups, anchor);
	assert.equal(terms.measured.tokens, 170000);
	assert.equal(terms.measured.budget, 260000);
});


test('普通投影不保留分段数组；分段前缀的每一项与单独投影一致，失效时覆盖旧值', () => {
	const units = [...original, unit(20, [userMessage('追加')])];
	for (const anchor of [undefined, proof, { ...proof, retained: true }, { ...proof, units: [...proof.units].reverse() }]) {
		const totals = { budgets: [0], cumulative: [0], adjusted: [0] };
		const normal = projectInput(634_208, units, anchor);
		assert.ok(!('budgets' in normal));
		assert.deepEqual(projectInput(634_208, units, anchor, false, 'no_report', totals), normal);
		for (let i = 0; i <= units.length; i++) {
			const step = projectInput(634_208, units.slice(0, i), normal.measured.reason === 'unverified' ? undefined : anchor);
			assert.equal(totals.budgets[i], step.measured.budget);
			assert.equal(totals.cumulative[i], step.measured.tokens);
			assert.equal(totals.adjusted[i], step.raw);
		}
	}
});
