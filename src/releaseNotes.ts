/**
 * 版本更新说明：发版时从上一个发布 tag 以来合并的 PR 里取「## 更新说明」一节拼出来，
 * 写进 latest.json 的 notes（桌面端更新弹窗）和 GitHub Release 正文。PR 模板见 .github/pull_request_template.md。
 */

/** PR 正文里更新说明的标题行。 */
const NOTES_HEADING = /^##\s*更新说明\s*$/;
/** 一节到下一个一级或二级标题为止。 */
const SECTION_HEADING = /^#{1,2}\s/;
/** 纯内部改动写的占位说明（前面可以带列表符号），不进更新说明。 */
const NO_USER_VISIBLE = /^(?:[-*+]\s*)?无用户可见变化[。.]?$/;
/** 围栏代码块的开头（可以带语言名）或结尾。 */
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;

/** 这一行是不是闭合了 marker 开的围栏代码块（同一种字符，长度不短于开头）。 */
function closesFence(line: string, marker: string): boolean {
	const match = FENCE_CLOSE.exec(line);
	return match !== null && match[1]![0] === marker[0] && match[1]!.length >= marker.length;
}

/** 统一换行，去掉 HTML 注释（模板里的提示文字）。 */
function cleanBody(body: string): string {
	return body.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * 从 PR 正文里取出「## 更新说明」一节的内容；没有这一节时退回 PR 标题（写成一条列表项）。
 * 写「无用户可见变化」的纯内部改动返回 null，不放进更新说明。
 */
export function extractUpdateNotes(title: string, body: string | null | undefined): string | null {
	const lines = cleanBody(body ?? '').split('\n');
	let fence: string | null = null;
	let start = -1;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		if (fence) {
			if (closesFence(line, fence)) fence = null;
			continue;
		}
		const open = FENCE_OPEN.exec(line);
		if (open) {
			fence = open[1]!;
			continue;
		}
		if (NOTES_HEADING.test(line.trim())) {
			start = index;
			break;
		}
	}
	let section = '';
	if (start >= 0) {
		// 代码块里的「## …」不是标题，不当成下一节的开头。
		fence = null;
		const collected: string[] = [];
		for (const line of lines.slice(start + 1)) {
			if (fence) {
				if (closesFence(line, fence)) fence = null;
				collected.push(line);
				continue;
			}
			const open = FENCE_OPEN.exec(line);
			if (open) {
				fence = open[1]!;
				collected.push(line);
				continue;
			}
			if (SECTION_HEADING.test(line.trim())) break;
			collected.push(line);
		}
		section = collected.join('\n').trim();
	}
	if (!section) {
		const fallback = title.trim();
		return fallback ? `- ${fallback}` : null;
	}
	if (NO_USER_VISIBLE.test(section)) return null;
	return section;
}

/** 把多个 PR 的更新说明拼成一份：去掉空的，中间空一行。 */
export function buildReleaseNotes(entries: readonly (string | null | undefined)[]): string {
	return entries.map(entry => entry?.trim() ?? '').filter(part => part.length > 0).join('\n\n');
}

/** 没有可用的 PR 更新说明时的兑底文字。 */
export function defaultReleaseNotes(version: string): string {
	return `Reman ${version}`;
}

/** 从 tag 里取版本号：v0.1.12 → 0.1.12。 */
export function versionFromTag(tag: string): string {
	return tag.trim().replace(/^v/, '');
}

/** 比较两个 vX.Y.Z 形式的 tag；不是这种形式的返回 null。 */
export function compareVersionTags(left: string, right: string): number | null {
	const parse = (tag: string) => {
		const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
		return match ? [Number(match[1]), Number(match[2]), Number(match[3])] as const : null;
	};
	const a = parse(left);
	const b = parse(right);
	if (!a || !b) return null;
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** 从已有 release 的 tag 里挑出比当前 tag 旧的最新一个；没有时返回 undefined（首个版本）。 */
export function previousReleaseTag(tags: readonly string[], currentTag: string): string | undefined {
	let best: string | undefined;
	for (const tag of tags) {
		if (tag === currentTag) continue;
		const order = compareVersionTags(tag, currentTag);
		if (order === null || order >= 0) continue;
		if (best === undefined || (compareVersionTags(tag, best) ?? 0) > 0) best = tag;
	}
	return best;
}
