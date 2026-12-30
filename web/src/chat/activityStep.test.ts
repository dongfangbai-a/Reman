import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IActivityCall, IMemberActivity } from '../api/types.ts';
import { requestStep, stepLabel, targetStep } from './activityStep.ts';

const labels = new Map([['custom', '搜索网页'], ['verbose', '一个很长的第三方工具说明']]);
const request = { requestId: 7, attempt: 1 };
const retry = { at: 16_000, maxRetries: 2, category: 'rate_limit' } as const;
function step(fields: Partial<IMemberActivity>, waiting = false) {
	const activity = { phase: 'model', output: null, calls: [], ...fields } as IMemberActivity;
	return targetStep({ status: waiting ? 'waiting_approval' : 'running', activity }, labels);
}

test('每次请求发出后才等待响应，按观测信号区分思考、正文和工具参数', () => {
	assert.equal(step({}).verb, '运行中');
	assert.equal(step({ request }).verb, '等待响应');
	assert.equal(step({ request, output: { type: 'reasoning' } }).verb, '思考中');
	assert.equal(step({ request, output: { type: 'text' } }).verb, '输出中');
	for (const [name, verb] of [['shell', '编写命令'], ['run_tool_script', '编写脚本'], ['write_file', '写入文件'], ['edit_file', '修改文件'],
		['send_message', '编写消息'], ['more_tools', '生成参数'], [undefined, '生成参数']] as const) {
		assert.equal(step({ request, output: { type: 'call', name } }).verb, verb);
	}
	assert.equal(step({ request: { ...request, requestId: 8 } }).verb, '等待响应');
	assert.equal(step({ request: { ...request, discard: true }, output: { type: 'text' } }).verb, '运行中');
});

test('重试倒计时和发起后的序号不混用，实际输出优先于序号', () => {
	const waiting = step({ request: { ...request, retry }, output: { type: 'text' } });
	assert.equal(stepLabel(waiting, 1_001), '15 秒后重试');
	assert.equal(stepLabel(waiting, 15_999), '1 秒后重试');
	assert.equal(stepLabel(waiting, 16_001), '准备重试');
	const next = { ...request, attempt: 3 };
	assert.equal(step({ request: next }).verb, '第 2 次重试');
	assert.equal(step({ request: next, output: { type: 'reasoning' } }).verb, '思考中');
	assert.equal(step({ request: next, output: { type: 'text' } }).retry, undefined);
});

test('整理短状态区分重新整理，整理卡片内能看见实际请求阶段；重试优先', () => {
	const phase = 'optimizing';
	assert.equal(step({ phase, request, optimizationRequest: 1 }).verb, '整理中');
	assert.equal(step({ phase, request, optimizationRequest: 2 }).verb, '重新整理');
	assert.equal(requestStep({ request, output: null })?.verb, '等待响应');
	assert.equal(requestStep({ request: { ...request, streaming: true }, output: { type: 'reasoning' } })?.verb, '思考中');
	assert.equal(requestStep({ request: { ...request, streaming: true }, output: { type: 'text' } })?.verb, '输出中');
	assert.equal(requestStep({ output: null }), undefined);
	assert.equal(stepLabel(step({ phase, request: { ...request, retry } }), 1_000), '15 秒后重试');
});

function call(name: string, args: unknown = {}): IActivityCall {
	return { callId: name, name, args };
}

test('审批、沙箱就绪、并行长任务依次优先；统计短状态不含具体参数', () => {
	const phase = 'tools';
	const cmd = call('shell', { command: 'git status\necho test' });
	const plan = call('update_plan');
	const script = call('run_tool_script');
	for (const pending of [{ ...cmd, sandboxInitializing: true }, { ...script, sandboxInitializing: [1] }] as const) {
		const fields = { phase, calls: [plan, pending] } as const;
		assert.equal(step(fields, true).verb, '等待审批');
		assert.equal(step(fields).verb, '初始化沙箱');
		assert.equal(step(fields).detail, undefined);
	}
	const result = step({ phase, calls: [plan, cmd, script] });
	assert.equal(stepLabel(result, 0), '执行命令');
	assert.equal(result.detail, 'git status');
	assert.equal(result.callId, cmd.callId);
	assert.equal(result.count, 2);
	assert.equal(step({ phase, calls: [plan] }).verb, '更新计划');
});

test('内置、间接调用、自定义与 MCP 工具共用短文案，长说明只留在详情里', () => {
	const tool = (name: string, args?: unknown) => step({ phase: 'tools', calls: [call(name, args)] });
	assert.equal(tool('run_tool_script').verb, '执行脚本');
	assert.equal(tool('browser', { action: 'open', url: 'https://example.org' }).verb, '打开网页');
	assert.equal(tool('browser', { action: 'click' }).verb, '操作浏览器');
	assert.equal(tool('more_tools', { action: 'describe', tool_name: 'read_pdf' }).verb, '查看工具说明');
	assert.equal(tool('more_tools', { action: 'call', tool_name: 'read_pdf', arguments: { path: 'a.pdf' } }).detail, 'a.pdf');
	assert.equal(tool('custom').verb, '搜索网页');
	assert.equal(tool('verbose').verb, '调用工具');
	assert.equal(tool('verbose').detail, labels.get('verbose'));
	assert.equal(tool('mcp_lookup').verb, '调用工具');
	assert.equal(tool('mcp_lookup').detail, 'mcp_lookup');
});
