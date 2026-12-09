/** 上下键在输入框里做什么：翻发送历史，还是交给光标。判断都放在这里，输入框只照着做。 */

export interface IHistoryInput {
	/** 按下的键。 */
	readonly key: string;
	/** 输入框里现在的文字：读 DOM 的 value，不用 React 的 state（组合输入时两边可能对不上）。 */
	readonly value: string;
	/** 输入法正在拼音选字。 */
	readonly composing: boolean;
	/** 输入框里有没有附件。 */
	readonly hasAttachments: boolean;
	/** 带 Ctrl、Shift、Alt 之类的组合键：那不是翻历史，是选择和移动光标。 */
	readonly modifier: boolean;
	/** 这个输入框的历史条数。 */
	readonly count: number;
	/** 正在翻第几条，没在翻时是 undefined。 */
	readonly index: number | undefined;
}

export type HistoryCommand =
	/** 翻出第 index 条（0 是最近一条）。 */
	| { readonly kind: 'show'; readonly index: number }
	/** 收回历史，输入框变空。 */
	| { readonly kind: 'clear' }
	/** 不翻历史了，翻出来的文字留着当普通输入，光标照常走。 */
	| { readonly kind: 'exit' }
	/** 什么都不做，但这个键也不给光标：已经在最早一条了，别让光标突然跳到开头。 */
	| { readonly kind: 'consume' };

/** 编辑用的键：按了就退出翻历史，之后上下键回到移动光标。 */
const EDIT_KEYS = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];

export function historyCommand(input: IHistoryInput): HistoryCommand | undefined {
	const { key, index, count } = input;
	// 输入法正在拼音时输入框里可能一个字都没有，这时候上下键是给输入法选字的，不能翻历史。
	if (input.composing) return undefined;
	if (index === undefined) {
		if (input.modifier || (key !== 'ArrowUp' && key !== 'ArrowDown')) return undefined;
		// 只有空的输入框才翻：有文字时上下键还是移动光标；带着附件时不翻，免得把别的文字和这个附件凑到一起。
		if (input.value !== '' || input.hasAttachments || count === 0) return undefined;
		return key === 'ArrowUp' ? { kind: 'show', index: 0 } : undefined;
	}
	// 已经在翻历史：上下键继续翻，框里有字也跟着翻（翻出来的就是字，不然只能翻一条）。
	if (input.modifier) return { kind: 'exit' };
	if (key === 'Escape') return { kind: 'clear' };
	if (EDIT_KEYS.includes(key)) return { kind: 'exit' };
	if (key === 'ArrowUp') return index + 1 < count ? { kind: 'show', index: index + 1 } : { kind: 'consume' };
	if (key === 'ArrowDown') return index === 0 ? { kind: 'clear' } : { kind: 'show', index: index - 1 };
	return undefined;
}
