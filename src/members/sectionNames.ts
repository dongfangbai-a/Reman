/**
 * 分组名的比较写法。运行时用它在「工作目录所在分组」里找已有的分组，网页端用它认成员是不是已经在工作目录所在分组里、
 * 哪个分组名是路径（列表标题要从左边省略），两边要认得一样，所以放在两边都能用的地方：只用字符串处理，不依赖 node:path。
 */

const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/**
 * 名字是不是绝对路径：Windows 上只认本地盘符路径（和运行时允许的工作目录一样），其他系统只认 `/` 开头的。
 * 运行时所在的系统还没取到时（platform 是 undefined）两种都认：网页端刚打开的一瞬间，先按最宽松的认法显示。
 */
export function isSectionPath(name: string, platform: string | undefined): boolean {
	if (platform === undefined) return DRIVE_PATH.test(name) || name.startsWith('/');
	return platform === 'win32' ? DRIVE_PATH.test(name) : name.startsWith('/');
}

/**
 * 路径写成分组名：Windows 的盘符路径统一用 `\`（`/` 和 `\` 都是分隔符），其他系统只用 `/` 作分隔符（`\` 是普通的文件名字符）；
 * 折叠连续的分隔符，去掉 `.` 段，`..` 段退到上一级（退到根目录为止）；盘符根目录（`E:\`）和根目录（`/`）留着分隔符。
 * 对绝对路径的结果和 node:path 的 normalize 一样（测试里对过），但不依赖它。
 * 于是 `E:\a\b`、`E:\a\b\`、`E:/a/b`、`E:\a\\.\b` 是同一个分组名；`E:\a\..\b` 是 `E:\b`；`/home/me/a\b` 保持原样。
 * 英文字母的大小写不动，重名由 sameSectionName 判断。platform 认定的不是绝对路径的名字原样返回（如其他系统上的 `E:/a`）。
 */
export function sectionPathName(path: string, platform: string | undefined): string {
	const trimmed = path.trim();
	const windows = DRIVE_PATH.test(trimmed) && (platform === undefined || platform === 'win32');
	const unix = !windows && trimmed.startsWith('/') && (platform === undefined || platform !== 'win32');
	if (!windows && !unix) return trimmed;
	const separator = windows ? '\\' : '/';
	const parts = trimmed.split(windows ? /[\\/]+/ : /\/+/);
	// 盘符路径的第一段是 `E:` 这样的盘符，根目录自己就是分隔符，都不算目录名。
	const segments: string[] = [];
	for (const part of windows ? parts.slice(1) : parts) {
		if (part === '' || part === '.') continue;
		if (part === '..') {
			segments.pop();
			continue;
		}
		segments.push(part);
	}
	const root = windows ? trimmed.slice(0, 2) : '';
	return segments.length === 0 ? `${root}${separator}` : `${root}${separator}${segments.join(separator)}`;
}

/**
 * 两个分组名是不是同一个：路径名先按 sectionPathName 归一，再只把英文字母折成小写比较（和数据库的 NOCASE 一样）。
 * 别的字符不折：数据库认为不同的两个名字，在这里也必须不同。
 */
export function sameSectionName(left: string, right: string, platform: string | undefined): boolean {
	return foldSectionName(left, platform) === foldSectionName(right, platform);
}

function foldSectionName(name: string, platform: string | undefined): string {
	const trimmed = name.trim();
	const folded = trimmed.replace(/[A-Za-z]/g, letter => letter.toLowerCase());
	return isSectionPath(trimmed, platform) ? sectionPathName(folded, platform) : folded;
}
