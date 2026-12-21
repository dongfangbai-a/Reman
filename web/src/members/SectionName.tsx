import { Folder } from 'lucide-react';

/**
 * 分组名。名字是路径时前面带一个目录图标（icon 为 false 时不带：用在句子里的时候），放不下就省略前面的路径、留后面的目录名
 * （目录名比前面的路径有信息），悬停看全。
 * 做法：外层从右往左排（direction: rtl），省略号就落在左边；内层再按从左往右排，路径本身不会颠倒。
 * isPath：这个分组是不是路径分组，由调用方判断（运行时所在的系统还没取到时按普通分组算，图标和菜单文案保持一致）。
 */
export function SectionName({ name, icon = true, isPath }: { name: string; icon?: boolean; isPath: boolean }) {
	if (!isPath) return <span className="min-w-0 truncate">{name}</span>;
	if (!icon) return <span className="min-w-0 truncate [direction:rtl]" title={name}><span className="[direction:ltr] [unicode-bidi:isolate]">{name}</span></span>;
	return (
		<span className="flex min-w-0 items-center gap-1">
			<Folder size={12} className="shrink-0" />
			<span className="min-w-0 truncate [direction:rtl]" title={name}>
				<span className="[direction:ltr] [unicode-bidi:isolate]">{name}</span>
			</span>
		</span>
	);
}
