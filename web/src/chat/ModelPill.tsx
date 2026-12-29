import * as Popover from '@radix-ui/react-popover';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ChevronDown, Zap } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../api/client.ts';
import { useModels } from '../api/directory.ts';
import { queryKeys } from '../api/keys.ts';
import type { IMember } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { modelKey, REASONING_LABELS } from '../members/aiForm.ts';
import { modelDisplay, ModelSelects } from '../members/ModelSelects.tsx';
import { Switch } from '../ui/Switch.tsx';

/** 私聊顶部的模型标签：写 AI 成员实际用的模型和思考强度，点开直接改，选了立刻保存。tall：放在输入框底部一行里，高一点；side：弹层往哪边开。 */
export function ModelPill({ member, tall = false, side = 'bottom' }: { member: IMember; tall?: boolean; side?: 'top' | 'bottom' }) {
	const models = useModels();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [open, setOpen] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	if (!models.data) return null;

	const display = modelDisplay(models.data, member.model);
	const effortValue = member.reasoningEffort ?? models.data.defaultReasoning ?? '';
	const effort = effortValue ? REASONING_LABELS[effortValue] ?? effortValue : undefined;
	// 成员没设自己的思考强度、用的是默认值时，悬停提示里说一声，和成员显式选的区分开。
	const defaultEffort = !member.reasoningEffort && effort !== undefined;
	const model = member.model ? modelKey(member.model.provider, member.model.model) : '';
	const reasoning = member.reasoningEffort ?? '';
	const fastMode = member.fastMode === true;
	const save = async (nextModel: string, nextReasoning: string, nextFastMode?: boolean) => {
		setSaving(true);
		setError(undefined);
		try {
			const [provider, name] = nextModel.split('\n');
			await api('PUT', `/v1/members/${member.memberId}/model`, nextFastMode !== undefined ? { fastMode: nextFastMode } : { model: nextModel ? { provider, name } : null, reasoning: nextReasoning || null });
			await queryClient.invalidateQueries({ queryKey: queryKeys.members });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setSaving(false);
		}
	};

	return (
		<Popover.Root open={open} onOpenChange={next => {
			setOpen(next);
			if (!next) setError(undefined);
		}}>
			<Popover.Trigger asChild>
				<button
					type="button"
					title={display.unavailable ? '模型不可用，点击更换' : defaultEffort ? '模型和思考强度（思考强度来自默认设置）' : '模型和思考强度'}
					className={clsx(
						'inline-flex min-w-16 max-w-52 items-center gap-0.5 rounded-full border pl-2.5 pr-1.5 text-xs transition-colors',
						tall ? 'h-7' : 'h-6',
						display.unavailable ? 'border-danger/40 text-danger hover:bg-danger-soft' : 'border-line-strong text-fg-2 hover:bg-hover hover:text-fg',
					)}
				>
					<span className="truncate">{display.name}{effort && ` · ${effort}`}</span>
					{fastMode && <span className="ml-0.5 shrink-0 text-accent" title="已开启快速模式"><Zap size={12} role="img" aria-label="已开启快速模式" /></span>}
					<ChevronDown size={13} className="shrink-0" />
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content align="start" side={side} sideOffset={6} collisionPadding={8} className="z-50 w-80 max-w-[calc(100vw-1rem)] rounded-lg border border-line bg-raised p-3 shadow-lg">
					<ModelSelects
						model={model}
						reasoning={reasoning}
						disabled={saving}
						onModel={next => void save(next, reasoning)}
						onReasoning={next => void save(model, next)}
						afterReasoning={<div className="flex min-h-8 flex-1 items-center justify-between gap-2 rounded-md border border-line px-2.5 text-xs" title="自下一次模型请求起生效，快速档可能产生额外费用">
							<span className="whitespace-nowrap">快速模式</span>
							<Switch label="快速模式" checked={fastMode} disabled={saving} onChange={next => void save(model, reasoning, next)} />
						</div>}
					/>
					{error && <div className="mt-2 text-xs text-danger">保存失败：{error}</div>}
					<div className="mt-3 flex items-center justify-between text-xs">
						<span className="text-fg-3">快速模式自下一次请求起生效</span>
						<button
							type="button"
							className="text-accent hover:underline"
							onClick={() => {
								setOpen(false);
								navigate('/settings/models');
							}}
						>
							模型设置
						</button>
					</div>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
