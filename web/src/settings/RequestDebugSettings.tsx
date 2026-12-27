import { Bug, Check, Copy } from 'lucide-react';
import { useState } from 'react';
import type { IRequestDebugState, RequestDebugMode } from '../../../src/common/modelRequestDebug.ts';
import { useRequestDebug, useSetRequestDebug } from '../api/modelRequestDebug.ts';
import { useCopy } from '../lib/clipboard.ts';
import { errorMessage } from '../lib/errors.ts';
import { ConfirmDialog } from '../ui/Dialog.tsx';
import { Select } from '../ui/Select.tsx';

const MODES = [
	{ value: 'off', label: '关闭' },
	{ value: 'summary', label: '摘要', description: '用量、诊断与分块哈希' },
	{ value: 'full', label: '详细', description: '另存请求正文和逐行文本' },
];

export function RequestDebugSettings() {
	const query = useRequestDebug();
	return (
		<section className="mt-3 rounded-xl border border-line bg-raised px-4 py-3">
			{query.data ? <ModeControl key={query.data.version} state={query.data} /> : (
				query.isError ? <button className="text-[13px] text-danger" onClick={() => void query.refetch()}>无法读取模型请求记录设置，点击重试</button> : null
			)}
		</section>
	);
}

/** 用模式版本作 key，别的页面切换或运行时重启时，未确认的旧对话框一起卸载。 */
function ModeControl({ state }: { state: IRequestDebugState }) {
	const { mode, version, directory, lastSaved, lastError } = state;
	const [confirm, setConfirm] = useState(false);
	const update = useSetRequestDebug();
	const clipboard = useCopy();
	const change = (next: RequestDebugMode) => update.mutate({ mode: next, version, ...(next === 'full' && { confirmContent: true }) });
	const error = update.isError ? errorMessage(update.error) : undefined;
	return (
		<>
			<div className="flex items-center justify-between gap-3">
				<h2 className="flex items-center gap-2 font-semibold"><Bug size={15} className="text-fg-3" />模型请求记录<span className="text-xs font-normal text-fg-3">开发</span></h2>
				<Select label="模型请求记录" size="sm" value={mode} options={MODES} className="w-24 shrink-0" disabled={!directory || update.isPending}
					onChange={value => { if (value === 'full') { update.reset(); setConfirm(true); } else if (value === 'off' || value === 'summary') change(value); }} />
			</div>
			<div className="mt-2 space-y-1.5 text-xs leading-relaxed text-fg-2">
				{mode === 'off' ? <p>在本机记录对话和压缩请求，排查缓存差异。摘要不含正文，详细记录包含对话内容。</p> : (
					<>
						<p className="text-danger">{mode === 'full' ? '正在记录所有 AI 成员的请求正文。' : '正在记录所有 AI 成员的请求摘要，不含正文。'}关闭页面后仍会记录，重启运行时后关闭。</p>
						<p>从下一次发送起生效。最多保留 256 次尝试、{state.limitBytes / 1024 / 1024} MiB，超出时移除最早的记录。</p>
					</>
				)}
				{directory && (mode !== 'off' || lastSaved) && (
					<div className="flex items-center gap-2 rounded-md bg-page px-2.5 py-2">
						<code className="min-w-0 flex-1 select-text break-all">{directory}</code>
						<button className="flex shrink-0 items-center gap-1 text-accent" onClick={() => clipboard.copy(directory)}>
							{clipboard.state === 'copied' ? <><Check size={13} />已复制</> : <><Copy size={13} />{clipboard.state === 'failed' ? '复制失败' : '复制路径'}</>}
						</button>
					</div>
				)}
				{lastSaved && <p>最近保存：{lastSaved.kind === 'optimization' ? '压缩' : '对话'}请求 #{lastSaved.requestId} · 第 {lastSaved.attempt} 次尝试</p>}
				{lastError && <p className="text-danger">{lastError}</p>}
				{!confirm && error && <p className="text-danger">{error}</p>}
			</div>
			<ConfirmDialog open={confirm} onOpenChange={open => { if (!update.isPending) { setConfirm(open); update.reset(); } }}
				title="保存详细请求正文？" confirmLabel="开启详细记录" onConfirm={() => change('full')} busy={update.isPending} error={error}
				detail={<div className="space-y-3 leading-relaxed">
					<p>当前运行时所有 AI 成员发送的对话和压缩请求都会以明文保存到本机，包括历史消息、系统提示、记忆、代码和工具结果。</p>
					<p>不记录请求头，图片和加密思考以摘要代替。正文仍可能含有密码、密钥或其他隐私，请勿直接分享文件。</p>
					<p>排查后请关闭记录。关闭不会删除已有文件，也不会取消已发出请求的记录。</p>
				</div>} />
		</>
	);
}
