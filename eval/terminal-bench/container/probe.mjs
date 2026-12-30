// 跑在任务容器里的小工具：用运行时的 HTTP 接口做适配器要做的那些事，省得每次都在外面拼长命令。
// 用法：node probe.mjs <action> [参数…]，输出一行 JSON。
//   state                    运行时起来了吗（/v1/state）
//   init <provider> <model> <toolsJson> <workdir>   建一个 AI 成员，输出它的编号
//   send <aiId> <textFile>   以「用户刚才直接对它说的话」把文件里的文字送进时间线（kind=user_input）
//   poll <aiId>（调试用）     成员状态、还在跑的后台任务数、事件流版本号
//   wait <aiId> <quietMs> <timeoutMs> [sinceVersion]   等成员停下来：quiescent（没有运行、没有整理、没有待处理的内容、没有后台任务），或者没在运行且有 stopReason；给了 sinceVersion 就只等 version 比它大的那次停下
//   busy <aiId>              除这个 AI 成员以外，还有哪些 AI 成员没彻底空闲（主成员停下后等子成员用）
//   who                      列出还没删除的 AI 成员（换容器后接着用同一个）
//   workdir <aiId> <path>    改成员的工作目录
//   usage                    模型用量合计
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const dataDir = process.env.REMAN_DATA_DIR ?? '/opt/reman/data';
const base = `http://127.0.0.1:${process.env.REMAN_PORT ?? '6100'}`;
const token = readFileSync(join(dataDir, 'access-token'), 'utf8').trim();

async function call(method, path, body) {
	const response = await fetch(base + path, {
		method,
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
		...(body === undefined ? {} : {}),
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`${method} ${path} ${response.status} ${text.slice(0, 300)}`);
	return text ? JSON.parse(text) : {};
}

const out = value => process.stdout.write(JSON.stringify(value) + '\n');

const [action, ...args] = process.argv.slice(2);
try {
	if (action === 'state') {
		const state = await call('GET', '/v1/state');
		out({ ok: true, revision: state.revision });
	} else if (action === 'init') {
		const [provider, model, toolsJson, workingDirectory, reasoning] = args;
		// 旧离线包无法识别下属授权；建成员、发题前确认运行时实际加载的配置，错误里不带配置内容。
		const config = await call('GET', '/v1/models');
		const matches = ref => ref?.provider === provider && ref?.model === model;
		const granted = config.providers.flatMap(p => p.models.filter(m => m.allowMemberAllocation === true)
			.map(m => ({ provider: p.id, model: m.model, unusable: p.apiKey.undecryptable })));
		if (config.error || !matches(config.defaultModel) || !matches(config.defaultSubMemberModel)
			|| granted.length !== 1 || !matches(granted[0]) || granted[0].unusable) {
			throw new Error('试次模型配置不符：主模型须是唯一可分配的可用模型且为下属默认模型。请检查 models.json 和 Reman 离线包版本。');
		}
		const definition = {
			model: { provider, name: model },
			// 思考强度显式给定，不依赖运行时的默认值。
			...(reasoning ? { reasoning } : {}),
			tools: [...new Set([...JSON.parse(toolsJson), 'sub_members'])],
			// 评测允许主成员自主创建协作者。
			skills: ['manage-members'],
			directMessage: 'all',
			timeAwareness: false,
		};
		// 无人值守：能设审批方式的工具都设成 allow（不问就执行）。有些工具本身就无需审批，写了会报错。
		const wanted = definition.tools;
		const info = (await call('GET', '/v1/tools')).tools;
		const toolPolicies = Object.fromEntries(
			info.filter(tool => wanted.includes(tool.name) && tool.policies.length > 0).map(tool => [tool.name, 'allow']),
		);
		const ai = (await call('POST', '/v1/members', {
			type: 'ai', name: '试次', definition, workingDirectory, toolPolicies,
		})).member;
		// 反查一遍实际装上的工具：评测环境里不该出现计划外的工具（浏览器、发消息、群聊这些）。
		// 以后改新成员的默认工具也不会悄悄漏进来。
		const actual = [...(await call('GET', `/v1/members/${ai.memberId}`)).member.tools].sort();
		// 始终启用的工具可能仍在旧评测清单里，运行时不会再把它们写进成员文件。
		const fixed = new Set(info.filter(tool => tool.configurable === false && tool.enabled).map(tool => tool.name));
		const expected = wanted.filter(name => !fixed.has(name)).sort();
		const extra = actual.filter(name => !expected.includes(name));
		const missing = expected.filter(name => !actual.includes(name));
		if (extra.length > 0 || missing.length > 0) {
			throw new Error(`成员的工具和预期不一致：多了 [${extra.join(', ')}]，少了 [${missing.join(', ')}]`);
		}
		out({ ok: true, aiId: ai.memberId, tools: actual });
	} else if (action === 'send') {
		const [aiId, textFile] = args;
		const text = readFileSync(textFile, 'utf8');
		// 用户直接对成员说话：进成员时间线、唤醒它，不属于任何对话（服务端注释也是这么写的）。
		// 不能用 POST /v1/messages —— 那是成员私聊，成员会看到「来源说明：来自成员 X」，行为完全不同。
		const { item } = await call('POST', `/v1/members/${aiId}/timeline`, { text });
		out({ ok: true, timelineItemId: item?.itemId ?? null, kind: item?.kind ?? null });
	} else if (action === 'busy') {
		// 除给定成员外，还有哪些 AI 成员没彻底空闲（主成员停下后等子成员用）。
		const [exceptId] = args;
		const states = (await call('GET', '/v1/member-states')).states;
		const busy = states.filter(state => state.memberId !== exceptId && state.state !== 'quiescent');
		out({ ok: true, busy: busy.map(state => state.memberId) });
	} else if (action === 'wait') {
		const [aiId, quietMs, timeoutMs, sinceVersion] = args;
		if (!Number.isSafeInteger(Number(quietMs)) || !Number.isSafeInteger(Number(timeoutMs))) {
			throw new Error('wait 要两个整数：静默窗口毫秒、最长等多少毫秒');
		}
		const since = sinceVersion === undefined ? '' : `&sinceVersion=${Number(sinceVersion)}`;
		if (sinceVersion !== undefined && !Number.isSafeInteger(Number(sinceVersion))) {
			throw new Error('sinceVersion 要整数');
		}
		// 长轮询：quiescent（没有运行、没有整理、没有后台任务、没有待处理内容）就是停下来，不用等静默窗口；
		// 没在运行且有 stopReason（failed / interrupted / paused）时也立即返回。
		// 给了 sinceVersion 就只等 version 比它大的那次停下（「停下 → 追加输入 → 再等」之间不错过）。
		const work = await call('GET', `/v1/members/${aiId}/work/wait?quietMs=${Number(quietMs)}&timeoutMs=${Number(timeoutMs)}${since}`);
		out({ ok: true, ...work.work });
	} else if (action === 'poll') {
		const [aiId] = args;
		const states = (await call('GET', '/v1/member-states')).states;
		const state = states.find(item => item.memberId === aiId) ?? null;
		const tasks = (await call('GET', `/v1/members/${aiId}/tasks`)).tasks;
		const revision = (await call('GET', '/v1/state')).revision;
		const running = tasks.filter(task => task.status === 'running');
		out({
			ok: true, revision,
			status: state?.status ?? 'gone',
			error: state?.error ?? null,
			activity: state?.activity ?? null,
			runningTasks: running.map(task => ({ taskId: task.taskId, toolName: task.toolName, startedAt: task.startedAt })),
			lastTask: tasks[0] ? { status: tasks[0].status, toolName: tasks[0].toolName } : null,
		});
	} else if (action === 'who') {
		const members = (await call('GET', '/v1/members')).members;
		const ais = members.filter(member => member.type === 'ai' && !member.deleted);
		out({ ok: true, ais: ais.map(member => ({ memberId: member.memberId, name: member.name, workingDirectory: member.workingDirectory ?? null })) });
	} else if (action === 'workdir') {
		const [aiId, dir] = args;
		const response = await call('PUT', `/v1/members/${aiId}/working-directory`, { workingDirectory: dir });
		out({ ok: true, workingDirectory: response.member?.workingDirectory ?? null });
	} else if (action === 'usage') {
		const usage = (await call('GET', '/v1/usage')).usage;
		out({ ok: true, usage });
	} else if (action === 'approve') {
		// 无人值守：把待审批的调用全部放行（scope=run，只对本次运行有效）。
		// cc / dsh 都没有审批环节，reman 不这么做就不对等；有些动作（改 .git 配置等）即使在 allow 策略下也要审批。
		const scope = args[0] ?? 'once';
		const pending = (await call('GET', '/v1/approvals?pending=1')).approvals ?? [];
		const approved = [];
		for (const approval of pending) {
			try {
				await call('POST', `/v1/approvals/${approval.approvalId}/approve`, { scope });
				approved.push(approval.approvalId);
			} catch (error) {
				// “修改运行时数据的调用只能允许本次”：某些动作只接受 once，这里退回 once 再试一次。
				if (scope !== 'once') {
					await call('POST', `/v1/approvals/${approval.approvalId}/approve`, { scope: 'once' });
					approved.push(approval.approvalId);
				} else {
					throw error;
				}
			}
		}
		out({ ok: true, approved });
	} else {
		throw new Error(`不认识的 action：${action}`);
	}
} catch (error) {
	out({ ok: false, error: String(error && error.message ? error.message : error) });
	process.exitCode = 1;
}
