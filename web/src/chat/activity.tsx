import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useToolCatalog } from '../api/directory.ts';
import type { IMemberState } from '../api/types.ts';
import { useNow } from '../lib/useNow.ts';
import { stepLabel, targetStep, type IStep } from './activityStep.ts';

export { RUNNING, type IStep } from './activityStep.ts';

/** 变化很快的普通状态至少停留这么久，免得一闪而过。 */
const MIN_SHOW_MS = 300;

/** 运行中的一个成员。 */
export interface IRunningMember {
	readonly memberId: string;
	readonly state: IMemberState;
}

/** 写着的内容，和开始写的时间。 */
interface IDisplayed {
	readonly step: IStep;
	readonly since: number;
}

export function isRunning(state: IMemberState | undefined): state is IMemberState {
	return state?.status === 'running' || state?.status === 'waiting_approval';
}

/** 过程、统计和成员预览共用状态。审批、沙箱、等待响应和重试直接切换，不沿用上一请求的输出。 */
export function useSteps(members: readonly IRunningMember[]): Map<string, IStep> {
	const [displayed, setDisplayed] = useState<ReadonlyMap<string, IDisplayed>>(() => new Map());
	const [tick, setTick] = useState(0);
	const catalog = useToolCatalog();
	const customLabels = useMemo(() => new Map((catalog.data ?? []).filter(tool => tool.customTool !== null)
		.flatMap(tool => tool.groupTools).map(tool => [tool.name, tool.label])), [catalog.data]);
	const targets = new Map(members.map(member => [member.memberId, targetStep(member.state, customLabels)]));
	const targetsKey = JSON.stringify([...targets]);
	useEffect(() => {
		const now = Date.now();
		const next = new Map<string, IDisplayed>();
		let changed = false;
		let wait = Infinity;
		for (const [memberId, step] of targets) {
			const current = displayed.get(memberId);
			const remaining = current && !step.immediate && !current.step.immediate ? current.since + MIN_SHOW_MS - now : 0;
			const same = current && sameStep(current.step, step);
			if (current && (same || remaining > 0)) {
				next.set(memberId, current);
				if (!same) wait = Math.min(wait, remaining);
				continue;
			}
			next.set(memberId, { step, since: now });
			changed = true;
		}
		if (changed || next.size !== displayed.size) setDisplayed(next);
		if (wait === Infinity) return;
		const timer = window.setTimeout(() => setTick(value => value + 1), wait);
		return () => window.clearTimeout(timer);
	}, [targetsKey, displayed, tick]);
	const steps = new Map<string, IStep>();
	for (const [memberId, target] of targets) {
		const previous = displayed.get(memberId)?.step;
		steps.set(memberId, !previous || target.immediate || previous.immediate ? target : previous);
	}
	return steps;
}

/** 一个成员现在写什么；没在运行时是 undefined。 */
export function useStep(memberId: string, state: IMemberState | undefined): IStep | undefined {
	return useSteps(isRunning(state) ? [{ memberId, state }] : []).get(memberId);
}

function sameStep(a: IStep, b: IStep): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/** 只让可见的倒计时每秒刷新，不让成员列表或整条时间线跟着重画。 */
function RetryCountdown({ step }: { step: IStep }) {
	return stepLabel(step, useNow());
}

export function StepText({ step }: { step: IStep }): ReactNode {
	return (
		<>
			{step.retry?.at !== undefined ? <RetryCountdown step={step} /> : step.verb}
			{step.detail && <> <code className="font-mono text-[12px] leading-none">{step.detail}</code></>}
			{step.count !== undefined && step.count > 1 && ` 等 ${step.count} 个工具`}
		</>
	);
}
