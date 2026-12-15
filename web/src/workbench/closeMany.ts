import { fileName } from './paths.ts';

/** 工作台标签的种类。 */
export type TabKind = 'terminal' | 'file' | 'context' | 'tasks' | 'git';

/** 算批量关闭要关哪些标签，只需要标签的种类、标识和文件标签的路径。 */
export interface ITabLike {
	readonly kind: TabKind;
	readonly key: string;
	/** 文件标签的路径；别的标签没有。 */
	readonly path?: string;
}

/** 「关闭所有…」里各类标签的名字：前面是「关闭所有」，所以 Git 这种带空格的词前面补一个空格。 */
const KIND_NAMES = {
	context: '上下文预览',
	tasks: '后台任务页',
	git: ' Git',
} as const;

/** 文件的扩展名（小写，不带点）；没有扩展名时是 undefined。点开头的名字（.gitignore）不算有扩展名。 */
export function extensionOf(path: string): string | undefined {
	const name = fileName(path);
	const index = name.lastIndexOf('.');
	return index <= 0 ? undefined : name.slice(index + 1).toLowerCase() || undefined;
}

/**
 * 「关闭其他（不含终端）」要关的标签：除了右键的这一个以外的标签，终端都留着。
 * 终端只有逐个关：关掉运行中的终端会终止里面的程序。
 */
export function closeOthers(tabs: readonly ITabLike[], target: ITabLike): readonly string[] {
	return tabs.filter(tab => tab.key !== target.key && tab.kind !== 'terminal').map(tab => tab.key);
}

/**
 * 右键一个标签时「关闭所有<同类>」的文字和要关的标签。同类（文件按扩展名）有 2 个以上才有，包含右键的这一个。
 * 终端没有这一项；没有扩展名的文件也没有。
 */
export function closeSameKind(tabs: readonly ITabLike[], target: ITabLike): { readonly label: string; readonly keys: readonly string[] } | undefined {
	if (target.kind === 'terminal') return undefined;
	const extension = target.kind === 'file' ? extensionOf(target.path ?? '') : undefined;
	if (target.kind === 'file' && extension === undefined) return undefined;
	const keys = tabs.filter(tab => tab.kind === target.kind && (target.kind !== 'file' || extensionOf(tab.path ?? '') === extension)).map(tab => tab.key);
	if (keys.length < 2) return undefined;
	return { label: target.kind === 'file' ? `关闭所有 .${extension} 文件` : `关闭所有${KIND_NAMES[target.kind]}`, keys };
}
