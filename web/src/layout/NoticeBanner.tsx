import { X } from 'lucide-react';
import { clearNotice, useNotice } from './uiState.ts';

/**
 * 页面顶部的提示条：操作没做成、但用户需要知道的事（比如成员建好了、却没能移进分组）。
 * 放在整个布局的顶上，不随列表和页面切换卸载；点「知道了」或再打开一次新建成员时清掉。
 */
export function NoticeBanner() {
	const text = useNotice(state => state.text);
	if (!text) return null;
	return (
		<div className="flex items-start gap-1.5 border-b border-line bg-warning/10 px-4 py-1.5 text-[13px] text-warning">
			<span className="min-w-0 flex-1 break-words">{text}</span>
			<button type="button" aria-label="知道了" className="shrink-0" onClick={clearNotice}><X size={14} /></button>
		</div>
	);
}
