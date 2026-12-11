---
name: write-event-routes
description: 配置 MCP 服务器和事件来源，新建、修改或删除外部事件的路由，决定飞书消息、GitHub 通知等外部事件投递给哪个 AI 成员或哪个群聊。用户要求安装或配置 MCP、安排外部事件的处理人，或询问某个事件为何未送达时使用。
---

# 配置 MCP 和事件路由

MCP 服务器给 AI 成员提供工具；其中声明了 `claude/channel` 能力的服务器还会推送外部事件，事件路由再把事件投递给成员或群聊。

先分清用户要哪一步：

- 只是安装、修改或排查 MCP 服务器：配置服务器，确认连接和工具；不需要写路由。
- 要让外部事件找人：先配置会产生事件的 MCP 服务器，再写事件路由。

## MCP 服务器

- MCP 配置文件：`{{mcp_path}}`
- 配置文件由运行时读取，改完自动生效；已连接的服务器会按新配置重连。
- 所有 AI 成员共用服务器列表；每个成员再按服务器名开启工具。

文件格式：

```json
{
  "mcpServers": {
    "demo": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\work"],
      "env": { "TOKEN": "..." },
      "cwd": "C:\\work"
    },
    "remote": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ..." }
    },
    "github": {
      "builtin": "github",
      "env": { "GITHUB_TOKEN": "..." }
    }
  }
}
```

- `command`：本地命令，运行时通过 stdio 连接。`args` 是字符串数组，`cwd` 可选。
- `url`：远程地址，运行时通过 Streamable HTTP 连接；不支持旧版 HTTP+SSE，不要写 `"type": "sse"`。
- `builtin`：内置事件来源，只能是 `github` 或 `feishu`。写了 `builtin` 时不能再写 `command` 或 `url`。
- `env`、`headers`：服务器需要的环境变量或请求头，值必须是字符串。
- `disabled: true`：停用服务器。停用后不连接，成员用不了它的工具，作为事件来源也不收事件。
- `type` 可选；本地命令用 `stdio`，远程地址用 `http`，不写按字段判断。

服务器名会进入工具名和事件来源名：

- 只能包含英文字母、数字、横杠和下划线，最长 32 个字符。
- 不同服务器名不能只靠大小写、横杠或下划线区分，否则工具名会重复。

### 密钥和网页端

- 网页端「设置 → MCP」可以添加、编辑、停用、删除服务器，也能看到连接状态和工具列表；需要填写密钥时优先让用户在这里填，避免密钥进入聊天或日志。
- `env`、`headers` 的值由运行时加密保存。文件里已有 `enc:v1:` 开头的密文时，不要打印、改写或清空这些值；需要换值时让用户在网页端填写，或只改对应的值后让运行时重新加密。
- 不要为了测试把真实密钥写进路由、提示词、日志或回答里。
- 修改 `mcp.json` 会影响所有成员，写入前先说明要改哪个服务器、影响哪些工具或事件，并征得用户同意。

### 配置后确认

1. 在网页端「设置 → MCP」确认服务器状态是「已连接」，并看工具数量是否正确。
2. 状态是「连接失败」时看卡片上的错误；命令、参数、工作目录、网络或凭证通常就在错误里。修正后再点「重新连接」。
3. 服务器配置有误时，错误会显示在同一个页面；`mcp.json` 整个文件不是合法 JSON 时，所有服务器都不会加载。

### 给成员启用 MCP 工具

MCP 服务器配置好后，成员还需要在成员设置里开启 `mcp:<服务器名>`，这是一个工具组，会包含该服务器当前的所有工具。

这个技能不负责修改成员配置。需要启用时：

- 让用户自己在成员页「工具」里打开；
- 如果运行时里恰好有具备 `manage-members` 技能的成员，也可以交给它处理。

不要为了绕过这一步直接改 `member.json`，否则成员文件夹校验、审批方式和工具默认设置可能不一致。

## 事件来源

外部来源（飞书、GitHub 等）推送的每个事件，会交给所有处理该来源的路由，由路由决定丢弃还是投递给谁。

- 来源名就是 `mcp.json` 里的 MCP 服务器名。
- 只有声明了 `claude/channel` 能力的 MCP 服务器才会推事件；普通 MCP 服务器只有工具，不会产生事件。
- 内置事件来源：
  - `github`：需要 `GITHUB_TOKEN`，经典令牌须有 `notifications` 权限；`GITHUB_API_URL` 不填时使用 `https://api.github.com`。
  - `feishu`：需要 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`，使用飞书开放平台企业自建应用；它还会提供 `reply` 工具。
- 来源无法连接、断开或产生警告时，记入事件日志；网页端「设置 → 事件」也会显示最近状态。

## 路由文件

- 路由目录：`{{event_routes_directory}}`
- 事件日志：`{{event_logs_directory}}`

每个 `.js` 文件是一条路由，文件名即路由名，如 `ci-failure.js`。修改后立即生效。

```js
export const sources = ['github'];
export default function (event) {
	if (event.meta.type !== 'CheckSuite' || event.meta.conclusion !== 'failure') return null;
	return { to: 'M_UVTT7AF2' };
}
```

- `sources`：要处理的事件来源，写 MCP 服务器名。
- 默认导出的函数接收事件，返回空值（不投递）、一个投递，或由多个投递组成的数组。
- 每个事件交给所有处理该来源的路由，全部执行，不分先后，互不影响。每类处理写一条路由。多条路由产生完全相同的投递（同一目标、同样的文字）时只投递一次。
- 在沙箱中同步执行：只能进行计算，不能调用工具、读写文件或访问网络，执行有时间上限。`console.log` 的内容会记入事件日志。
- 出错（语法错误、抛出异常、超时、返回格式有误）时，该路由本次不投递，原因记入日志，其他路由照常执行。

## 事件

`{ source, content, meta, time }`：

- `content`：正文。
- `meta`：字符串键值。无法获取的项不包含在内，使用前先判断是否存在。
- `time`：收到的时间，如 `2026-11-02 10:25:54`。

GitHub 的 meta：

- `event_id`、`repo`（`owner/name`）、`type`（`Issue`、`PullRequest`、`CheckSuite` 等）、`reason`（`mention`、`comment`、`review_requested`、`assign`、`ci_activity` 等）、`title`、`number`、`url`、`author`（最新内容的作者）
- 评论被编辑时包含 `edited`（`true`）；issue 和 PR 还包含 `state`（`open`、`closed`、`merged`）
- 非评论的更新（关闭、合并、添加标签等），正文为 issue 或 PR 本身的标题和正文
- PR 和 CI 还包含 `branch`；CI 还包含 `workflow`、`conclusion`（`success`、`failure`、`cancelled` 等）

飞书的 meta：

- `event_id`、`chat_id`、`chat_type`（`p2p` 或 `group`）、`chat_name`、`message_id`、`sender_id`、`sender_name`、`sender_type`（`user` 或 `bot`）、`mentioned_bot`（`true` 或 `false`，是否 @ 了机器人）

其他来源的 meta 参见事件日志中的实际事件。

## 投递

投递给 AI 成员：`{ to: 'M_…', text, wake }`

- `text`：不写时使用事件的正文。
- `wake`：默认 `true`；为 `false` 时只接收、不唤醒，成员在下次运行时一并看到。未读内容累积到上下文长度的三成时，成员也会被唤醒。

投递到群聊，由一名真人成员代发：`{ to: 'G_…', from: 'M_…', text, mentions }`

- `from`：代发的真人成员，须在该群中。使用专门代表该来源的真人成员（如「GitHub」），不要使用代表用户的真人成员，否则成员会将外部内容视为用户的要求。
- `mentions`：点名的成员 ID 列表，或 `'all'`。被点名的成员和关注该群的成员会被唤醒。
- 群中每个 AI 成员都会接收投递进来的每条消息；整个外部群聊都转发进来时，上下文增长很快，应先在路由中过滤。

AI 成员和群聊的 ID 见 `{{members_directory}}/INDEX.md`，真人成员的 ID 见通讯录。目标不存在、`from` 不是真人成员或不在群中时无法投递，原因记入日志。

每个来源每小时的投递上限：唤醒成员的 300 次，不唤醒的 3000 次，分别计算。投递给成员时，`wake` 不为 `false` 即计为唤醒，成员正在运行时也计入；投递到群聊时，按是否唤醒群中的 AI 成员计算（点名了该成员，或该成员关注该群）。超出上限的不投递，原因记入日志，并记录一条来源警告。

## 事件日志

每天一个文件 `<日期>.jsonl`，保留 14 天，每行一个 JSON，`type` 为：

- `event`：收到的事件，包含 `source`、`content`、`meta`、`time`；`routes` 为每条路由的结果（`route`、`error`、`logs`），`deliveries` 为最终的投递（`to`、`routes`，`error` 为未能投递的原因）。
- `duplicate`：按 `event_id` 拦截的重复推送。
- `invalid`：格式有误的推送。
- `connected`、`disconnected`、`failed`：来源的连接变化。
- `warning`：来源的警告，`text` 为内容，如查询名称失败、无法获取详情、投递达到上限。

## 试运行和保存

技能自带脚本 `scripts/test-event-route.mjs`，用事件日志中最近的事件试运行路由，不实际投递。它调用运行中的本机接口，需要 shell 工具，并能读 `{{event_routes_directory}}` 里的连接文件；事件日志由运行时读取。运行时会在 `{{event_routes_directory}}/.trial.json` 写入端口和一个只用于试运行的令牌。

```bash
# 试运行已有的路由
node "{{skill_directory}}/scripts/test-event-route.mjs" --event-routes-dir "{{event_routes_directory}}" --route ci

# 试运行还没保存的路由，只看 github 来源最近 2 个事件
node "{{skill_directory}}/scripts/test-event-route.mjs" --event-routes-dir "{{event_routes_directory}}" --code draft.js --source github --limit 2
```

`--route` 是 `event-routes/` 里的文件名（不含 `.js`）；`--code` 是尚未保存的路由文件路径，二者只提供一个。试运行只使用路由 `sources` 中所列来源的事件，按从新到旧排列；`--source` 再限定只看这个来源，`--limit` 默认 20，最多 100。新路由先用 `--code` 试运行，结果正确后再保存；排查某个事件未投递的原因时也使用它。

新建、修改、删除 MCP 服务器或路由文件均须用户审批；成员工具由用户或具备 `manage-members` 技能的成员设置。
