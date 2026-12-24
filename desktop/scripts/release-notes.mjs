// 发版时生成更新说明：取上一个发布 tag 之后合并到当前 tag 的 PR，把正文里「## 更新说明」一节拼起来。
// 用法：node --disable-warning=ExperimentalWarning desktop/scripts/release-notes.mjs --repo <owner/name> --tag <tag>
// 需要 gh（用 GH_TOKEN 或已登录的 gh）。结果写到标准输出；没有可用的说明时输出默认文字。
import { execFileSync } from 'node:child_process';
import { buildReleaseNotes, defaultReleaseNotes, extractUpdateNotes, previousReleaseTag, versionFromTag } from '../../src/releaseNotes.ts';

const args = process.argv.slice(2);
const value = name => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : undefined;
};
const repo = value('repo');
const tag = value('tag');
if (!repo || !tag) {
	console.error('用法：release-notes.mjs --repo <owner/name> --tag <tag>');
	process.exit(1);
}
const version = versionFromTag(tag);

// 响应可能很大（compare 带文件补丁）：给足缓冲，并且用 --jq 只取需要的字段。
const MAX_BUFFER = 64 * 1024 * 1024;
const gh = (...ghArgs) => execFileSync('gh', ['api', ...ghArgs], { encoding: 'utf8', maxBuffer: MAX_BUFFER });
const ghJson = (...ghArgs) => {
	const text = gh(...ghArgs);
	return text.trim() ? JSON.parse(text) : undefined;
};
const ghLines = (...ghArgs) => gh(...ghArgs).split('\n').map(line => line.trim()).filter(Boolean);
const enc = ref => encodeURIComponent(ref);

// 发布 tag 分页取完（超过 100 个 release 时也不漏）。
const tags = ghLines('--paginate', `repos/${repo}/releases?per_page=100`, '--jq', '.[].tag_name');
const previous = previousReleaseTag(tags, tag);
if (!previous) {
	// 首个版本没有上一个发布 tag，没有可汇总的 PR。
	console.log(defaultReleaseNotes(version));
	process.exit(0);
}

// compare 最多返回 250 个提交；只取 sha 和总数，免得带上文件补丁。
const compare = ghJson(`repos/${repo}/compare/${enc(previous)}...${enc(tag)}`, '--jq', '{ total: .total_commits, shas: [.commits[].sha] }');
let shas = compare?.shas ?? [];
if ((compare?.total ?? 0) > shas.length) {
	// 提交超过 compare 的上限：从当前 tag 的提交列表往回走到上一个 tag 为止，再翻回从旧到新。
	const stop = gh(`repos/${repo}/commits/${enc(previous)}`, '--jq', '.sha').trim();
	const walked = [];
	for (let page = 1; ; page++) {
		const batch = ghJson(`repos/${repo}/commits?sha=${enc(tag)}&per_page=100&page=${page}`, '--jq', '[.[].sha]') ?? [];
		let reached = false;
		for (const sha of batch) {
			if (sha === stop) {
				reached = true;
				break;
			}
			walked.push(sha);
		}
		if (reached || batch.length < 100) break;
	}
	shas = walked.reverse();
}

const notes = [];
const seen = new Set();
for (const sha of shas) {
	const pulls = ghJson(`repos/${repo}/commits/${sha}/pulls`) ?? [];
	// 压缩合并和普通合并的 PR 用 merge_commit_sha 对上这个提交；变基合并的 PR 会有多个提交指向同一个 PR，按编号去重。
	// 找不到时优先取已合并的 PR，别拿到未合并或无关的 PR。
	const pull = pulls.find(item => item.merge_commit_sha === sha) ?? pulls.find(item => item.merged_at) ?? pulls[0];
	if (!pull || seen.has(pull.number)) continue;
	seen.add(pull.number);
	notes.push(extractUpdateNotes(pull.title ?? '', pull.body));
}
const text = buildReleaseNotes(notes);
console.log(text || defaultReleaseNotes(version));
