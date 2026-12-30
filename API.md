# Reman 接口

运行时和前端之间：命令和查询走 HTTP，请求和返回都是 JSON；运行时主动发出的通知走一条 SSE 事件流。

## 约定

- 只监听本机，默认 `http://127.0.0.1:6001`。
- `/v1` 下的请求要带 `Authorization: Bearer <访问令牌>`，或者带网页端用令牌换来的 Cookie。用 Cookie 的非 GET 请求还要检查 `Origin`，不接受来自其他网页的请求。`/v1` 以外的 GET 请求返回网页端的静态文件，不需要认证。
- 成员的浏览器发出的本机请求带 `X-Reman-Member-Browser` 头，带这个头的请求一律拒绝（403），包括经过开发服务器转发的：成员不能用网页端和接口。
- `Host` 的主机名只接受 `127.0.0.1`、`localhost`、`[::1]`，端口不限；其他的拒绝（403）。
- 出错时返回对应的状态码和 `{ "error": { "code": "...", "message": "..." } }`，`message` 是给人看的中文说明。
- 文中的 `:memberId` 是成员 ID（`M_` 开头）。其他 ID 的开头：群聊 `G_`、终端 `T_`、后台任务 `B_`、定时 `R_`、附件 `A_`、分组 `L_`。
- 上传文件的接口，请求体是文件内容本身，不是 JSON。

## 连接

| 接口 | 说明 |
|---|---|
| `GET /v1/state` | `{ epoch, revision, platform }`：事件流现在的纪元和版本号，以及运行时所在的系统（Node 的 `process.platform`，如 `win32`、`linux`、`darwin`；网页端认路径时用） |
| `POST /v1/session` | 网页端拿链接里的令牌换 Cookie（`reman_token_<端口>`，HttpOnly；旧的无端口 `reman_token` 仍兼容），之后的请求（包括图片和下载）都靠 Cookie；Cookie 名带端口，同一浏览器开多个运行时互不覆盖 |
| `GET /v1/events` | SSE 事件流，见最后「事件流」 |
| `GET /v1/notification-settings` | 通知设置 `{ settings, initialized }`；`settings` 是 `{ inboxNotifications, failureNotifications, messageNotifications, notifyHumans, stopReminderMemberIds }`，`messageNotifications` 是 `off`、`mentions` 或 `all`，`notifyHumans` 是真人 ID 数组或 `null`（默认只提醒第一个真人）；`initialized` 为 `false` 表示还没保存过，网页端第一次读时把旧 localStorage 里的偏好迁移过来 |
| `PUT /v1/notification-settings` | 改通知设置，可以只给要改的字段；校验通过后写进数据目录的 `notifications.json`，返回和 GET 一样 |
| `PUT /v1/members/:memberId/stop-reminder` | `{ "enabled": boolean }`：给单个 AI 成员开启或关闭常驻停止提醒，返回最新通知设置。前台也提醒，不补发过去的状态；同次出错只发一条 |
| `GET /v1/notifications/stream` | 桌面壳和浏览器共用的 SSE 通知流，见最后「通知流」 |

## 模型

| 接口 | 说明 |
|---|---|
| `GET /v1/models` | 读 `models.json`，不含 key（只给末四位作为预览，key 太短时为空；`undecryptable` 为 `true` 时加密保存的 key 解不开，要重新填写） |
| `PUT /v1/models` | 整个替换 `models.json`；供应商没给 `apiKey` 时沿用原来的，给了的加密后保存 |
| `GET /v1/providers/:providerId/upstream-models` | 拉取模型列表。可选的 `inputModalities`、`contextWindow`、`maxOutputTokens`、`reasoningLevels` 是上游声明；`vision` 缺省表示未知，`false` 表示输入列表中没有图片 |
| `POST /v1/models/test` | 测试一个已添加的模型能不能用：`{ provider, model }`（模型名可能带 `/`，所以放在请求体里），用已保存的地址和 key 发一次请求，60 秒超时。能用时返回 `{ ok: true, reply, firstOutputMs, totalMs, usage }`，`reply` 是回复的文字（可能为空），`firstOutputMs`、`usage` 服务没报告时为 `null`；不能用时也正常返回 `{ ok: false, error }`，`error` 是给人看的原因，包括供应商或模型不存在、key 解不开。缺 `provider` 或 `model` 时报错（400）。不算运行，不进时间线 |

`GET /v1/models` 及 `PUT /v1/models` 支持可选 `compactionModel`，形如 `{ "enabled": true, "provider": "p", "model": "small", "reasoning": "low" }`。`reasoning` 可省略。旧客户端 PUT 省略整个字段时保留已有设置。要关闭请提交 `enabled: false` 并保留模型引用，删除关闭状态下的目标模型时同步清除引用。启用时不得删除所选模型或供应商。

`GET /v1/models` 及 `PUT /v1/models` 支持可选 `defaultReasoning`：成员没在 `member.json` 里指定 `reasoning` 时用的思考强度，取值为 `low`、`medium`、`high`、`xhigh`、`max`。旧客户端 PUT 省略该字段时保留已有设置，提交 `null` 清除。成员自己设置的思考强度优先，没设置时用这个默认值；普通对话请求、上下文预览和跟随对话模型的整理都用成员实际生效的强度。

`GET /v1/models` 的模型条目含 `allowMemberAllocation`（旧配置缺省为 `false`）；旧客户端 PUT 省略它时，只对同一供应商 ID 和模型名保留原授权，显式提交 `false` 撤权。可选 `defaultSubMemberModel: { "provider": "p", "model": "small" }` 独立于 `defaultModel`，必须选已授权模型。PUT 省略时保留，提交 `null` 清除；撤权或删除现有下属默认引用的模型或供应商时会一并清除原选择。不会修改已有成员配置。

## 成员

AI 成员和 `definition` 中可选 `compactionModel`。省略时跟随对话，`{ "mode": "global" }` 跟随全局，全局关闭时跟随对话。`{ "mode": "custom", "provider": "p", "model": "small", "reasoning": "low" }` 为成员单独指定，独立于全局开关。专用模型不传 `reasoning` 时由供应商决定。只改对话模型的快捷接口保留该设置。完整替换 `definition` 时请带回要保留的字段。

| 接口 | 说明 |
|---|---|
| `GET /v1/members` | 全部成员，包括已删除的（`deletedAt` 不为 `null`）和彻底删除的（`purged` 为 `true`，对话里显示发送者用）。已删除的 AI 成员带 `deletion`：删除时解散的群聊、退出的群聊、暂停的定时数 |
| `GET /v1/members/:memberId` | 一个成员 |
| `POST /v1/members` | 新建成员，见下 |
| `PUT /v1/members/:memberId/files` | 改 AI 成员的文件：`definition` 替换已知成员配置，已有未知字段及值原样保留。`prompt` 替换 `prompt.md`。只给 `prompt` 时不改写 `member.json`。`definition.workingDirectory` 显式写了绝对路径或 `null` 时生效，省略时保持现有工作目录 |
| `GET /v1/members/:memberId/memory` | AI 成员的记忆：`{ memory, limit }`，`memory` 是 `memory.md` 的内容（没有时是空字符串），`limit` 是上限字数 |
| `PUT /v1/members/:memberId/memory` | `{ "memory": "..." }` 替换记忆，空字符串删掉 `memory.md`；会刷新成员上下文开头的记忆。返回和 GET 一样 |
| `GET /v1/members/:memberId/plan` | AI 成员的计划：`{ items, updatedAt }`，`items` 每项 `{ text, status }`，按成员写的顺序，`status` 是 `pending`、`in_progress` 或 `completed`；`updatedAt` 是最近一次更新的时间。没有更新过时 `items` 是空列表、`updatedAt` 是 `null`；清空过、或全部完成后自动清空了时 `items` 是空列表，所以不会出现全部是 `completed` 的计划。计划只由成员用 `update_plan` 更新，用户只能清空（见下一行） |
| `DELETE /v1/members/:memberId/plan` | 清空 AI 成员的计划，返回清空后的计划（写法同上，`items` 是空列表）。计划不为空时，在成员的时间线末尾追加一条变动说明「用户清空了你的计划。」，不唤醒成员；本来就是空的时不做什么。成员忘了更新计划时用 |
| `PUT /v1/members/:memberId/model` | `{ "model": { "provider": "...", "name": "..." } \| null, "reasoning": "high" \| null, "fastMode"?: boolean }`：同时提供 `model` 和 `reasoning`，或只提供 `{ "fastMode": true/false }` 更新开关。未提交的字段保持原值。快速模式从下一次发送的对话或整理请求起生效，`null` 表示用默认模型、不指定思考强度 |
| `PUT /v1/members/:memberId/description` | 真人的备注：`{ "description": "..." }`，空字符串清空。AI 成员的备注在 `member.json` 里 |
| `PUT /v1/members/:memberId/working-directory` | `{ "workingDirectory": "<绝对路径>" \| null }`，绝对路径在 Windows 上只认本地盘符路径（如 `C:\project`），不支持网络路径和设备前缀；`null` 表示用默认工作目录；同时写回 `member.json`。成员文件夹缺少 `member.json` 时返回 404，`member.json` 本身有错时返回 400 |
| `PUT /v1/members/:memberId/avatar` | 换头像，请求体是 png、jpg、webp 或 gif 图片 |
| `DELETE /v1/members/:memberId/avatar` | 删除头像 |
| `GET /v1/members/:memberId/avatar` | 取头像：成员文件夹里的头像文件；已删除的成员没有 |
| `DELETE /v1/members/:memberId/browser` | 清除成员的浏览数据，先关掉它的浏览器 |
| `DELETE /v1/members/:memberId` | 删除 AI 成员：删掉它的文件夹，成员被软删除；它建的群聊解散、所在的群聊退出，定时暂停，浏览数据保留，都能恢复 |
| `POST /v1/members/:memberId/restore` | 恢复已删除的 AI 成员：成员文件夹不存在时用运行时存的内容生成，已有同名文件夹时用文件夹里的内容；恢复删除时解散和退出的群聊，定时继续 |
| `POST /v1/members/:memberId/purge` | 彻底删除已删除的 AI 成员：删掉只属于它的数据（存的成员文件、时间线和运行记录、计划、定时、工具审批方式、浏览数据，成员页分组里的它、使用者看到哪一条），对话里的消息保留；名字空出来，不能恢复 |
| `GET /v1/member-folders` | 成员文件夹的读取结果：每个文件夹读出了什么、有什么问题；`workspacesDirectory` 是默认工作目录所在的目录 |
| `GET /v1/directories?path=<绝对路径>` | 列出运行时所在机器上这个目录的子目录（不含隐藏目录），选择工作目录用；不给 `path` 时只返回用户目录和各个盘符 |

新建成员 `POST /v1/members`：

AI 成员的 `definition` 与 `member.json` 使用相同的已知字段校验。提交未知字段时，创建和文件更新响应包含 `warnings` 字段路径数组，例如 `["model.displayHint", "autonomy"]`。提交的未知值不写入文件。已有文件的未知值在写回和软删除恢复时保留。`GET /v1/member-folders` 在 `warning` 状态中列出成员文件里的未知路径。

- 真人：`{ "type": "human", "name": "..." }`。
- AI 成员：`{ "type": "ai", "name": "...", "definition": {...}, "prompt": "...", "toolPolicies": { "<工具名>": "<审批方式>" }, "workingDirectory": "..." }`，除了 `type` 和 `name` 都可以不给。`workingDirectory` 必须是绝对路径（Windows 上只认本地盘符路径，如 `C:\project`，不支持网络路径和设备前缀），也可以写在 `definition` 里；最外层写了时以最外层为准。运行时建成员文件夹，没给的工具设置和技能按现在的默认设置记下来，以后改默认设置不影响它。审批方式和工作目录先检查，有误时什么都不建。

成员数据里：

- `skills`：AI 成员实际在用的技能；`member.json` 没写 `skills` 时是新成员的默认技能。
- `timeAwareness`：AI 成员的时间感知开没开（收到的内容带不带时间，见运行时设计第 5 部分「时间」）；`member.json` 没写时是 `true`。在 `definition` 里改。
- `idleCompaction`：缓存过期前整理的设置 `{ enabled, tokens, idleMinutes }`；`member.json` 没写时是 `{ enabled: false, tokens: 200000, idleMinutes: 25 }`。在 `definition` 里改，或用 `PUT /v1/members/:memberId/idle-compaction`。
- `defaultWorkingDirectory`：默认工作目录（数据目录的 `workspaces/<成员 ID>`，第一次用到时创建）；真人是 `null`。
- `workingDirectory`：当前实际使用的工作目录；`member.json` 显式写了就用文件的，省略时保持原有设置。
- `workingDirectoryProblem`：指定的工作目录不存在、不是文件夹或无法访问时写明原因（每次取成员数据时检查），否则是 `null`。

## 工具和审批方式

| 接口 | 说明 |
|---|---|
| `GET /v1/tools` | 全部工具和新成员的默认设置，见下 |
| `PUT /v1/tool-defaults/:toolName` | 改新成员的默认设置：`{ "enabled": false, "policy": "ask" }`，可以只给一项；自定义工具写 `custom:<文件夹名>`，MCP 服务器不能设；返回新的 `tools` |
| `DELETE /v1/tool-defaults` | 全部恢复内置默认；返回新的 `tools` |
| `GET /v1/members/:memberId/tools` | 这个 AI 成员的工具：是否启用、审批方式 |
| `PUT /v1/members/:memberId/tools/:toolName` | `{ "policy": "..." }` 改这个成员某个工具的审批方式；MCP 服务器写 `mcp:<服务器名>`；返回新的 `tools` |

`GET /v1/tools` 的每一项：

- `enabled`、`policy` 是新成员的默认设置，`builtinEnabled`、`builtinPolicy` 是内置默认。
- `configurable` 为 `false` 的工具始终可用，调用无需审批，不能设置开关或审批方式。`search_history` 属于这类工具，`policies` 为空数组。
- `progressive` 表示是否通过 `more_tools` 渐进式提供。`search_history` 为 `true`，`view_image` 为 `false`，启用后直接提供工具定义。
- `label`：给用户看的短说明，如「执行命令」；MCP 服务器是 `null`。
- `autoPolicy`：能由工具自己判断要不要审批（审批方式 `auto`）的工具，写这种方式的名字和规则说明（`{ "label": "...", "description": "..." }`）；其他工具是 `null`。
- `run_tool_script` 只能开关、不用审批：它的 `policies` 是空的，`policy` 总是 `allow`，不能给它设审批方式。
- 每个 MCP 服务器是一项，`mcpServer` 是服务器名（其他工具是 `null`），单个 MCP 工具不列出。新成员的默认设置不能改 MCP，MCP 的审批方式默认 `ask`。
- 每项自定义工具是一项，名字是 `custom:<文件夹名>`，`customTool` 是 `{ "folder": "...", "origin": "builtin" 或 "own", "disabled": 停用了没有, "problem": 未配置的原因或 null }`（其他工具是 `null`；停用和未配置只影响调用的结果，成员照常有这些工具），`groupTools` 列出它的工具。审批方式按能力提供 `ask`、`auto`、`allow`：`tool.json` 声明文件夹级 `autoPolicy` 且每个工具都声明 `accesses` 时提供 `auto`，`autoPolicy` 返回审批方式的名称和规则说明；否则只有 `ask`、`allow`。内置默认按 `tool.json` 的 `defaultPolicy`。新成员的默认设置能改自定义工具（`PUT /v1/tool-defaults/custom:<文件夹名>`），内置默认不启用。

## 审批和后台任务

| 接口 | 说明 |
|---|---|
| `GET /v1/model-request-debug` | 当前模型请求记录设置 `{ mode, version, directory, limitBytes, lastSaved?, lastError? }`。`directory` 是本机目录（无数据目录为 `null`），`lastSaved` 是本进程最近写入的 `{ requestId, attempt, kind }`。不返回文件内容。 |
| `PUT /v1/model-request-debug` | `{ mode: "off" \| "summary" \| "full", version, confirmContent? }`，返回最新状态。仅本机可开启，`full` 必须带 `confirmContent: true`。过期版本返回 409 `stale_mode`。切换只影响后续发出的尝试，不修改正在发送的请求。见[模型请求记录](CONFIG.md#模型请求记录)。 |
| `GET /v1/unattended` | 当前实例的无人值守状态 `{ "enabled": false, "version": "..." }`。版本随切换或重启改变，不跨实例使用 |
| `PUT /v1/unattended` | `{ "enabled": true, "version": "...", "approveIds": [1, 2] }`，返回最新状态。必须带上读取的版本，不匹配时返回 409 `stale_mode`。仅从关闭切到开启时，一并允许 `approveIds` 中仍在等待的工具审批（每项仅本次，默认空）；现有未接管的终端请求自动拒绝并唤醒等待者，不影响用户正在操作的终端。开启后，新的工具审批仍记录原因但直接批准；新的终端接管请求不入队，直接告诉成员无人值守。仅当前进程生效，见 [配置参考](CONFIG.md#无人值守) |
| `GET /v1/approvals?memberId=&pending=0` | 审批请求；默认只列待处理的，`pending=0` 时也列已处理的；`memberId` 只看一个成员 |
| `POST /v1/approvals/:approvalId/approve` | 批准：`{ "scope": "once" }` 只允许这一次（默认）；`"code"` 这段脚本里这个工具都允许，只用于脚本里的调用；`"run"` 这次运行里这个工具都允许（写入文件和修改文件算一起），同一次运行里这个工具其他待处理的审批一起通过；`"terminal"` 这个成员往这个终端里的输入都允许，到终端关闭为止，只用于 `terminal` 有审批原因（`reasons` 不为空）的调用，新建终端的调用管新建的终端。受保护的调用（审批请求的 `protectedReasons` 不为空：改运行时的数据、读令牌和密钥）只能 `once` |
| `POST /v1/approvals/:approvalId/deny` | 拒绝：`{ "reason": "..." }`，原因可以不给，会告诉成员 |
| `GET /v1/members/:memberId/tasks` | 成员的后台任务 |
| `POST /v1/tasks/:taskId/cancel` | 取消后台任务 |
| `GET /v1/runs/:runId/calls/:callId/code-calls` | 一次 `run_tool_script` 的脚本里每次工具调用的记录；没有时是空列表 |
| `GET /v1/runs/:runId/calls/:callId/output` | 执行中的 `shell` 调用到目前为止的输出：`{ output: string }`，和最后的结果一样保留开头和结尾、中间省略。调用已经结束、不是 `shell` 或不存在时 404，结果从时间线或后台任务里取 |

## 运行和时间线

| 接口 | 说明 |
|---|---|
| `GET /v1/member-states` | 全部 AI 成员的状态，见下 |
| `GET /v1/members/:memberId/work?quietMs=` | 这个成员现在在干什么、是不是彻底空闲。`state`：`running`（有回复运行）、`optimizing`（有整理上下文的运行：手动、跑完自动、缓存过期前整理）、`waiting_tasks`（没有运行，但有后台任务在跑）、`pending`（有会唤醒它的内容还没处理：暂停中、重启屏障里）、`quiescent`（彻底空闲）；`phase`：运行到哪一步（`model`、`tools`、`waiting_approval`、`optimizing`），不在运行时是 `null`；`quiescent`：`state` 是 `quiescent`；`stopReason`：停着但不是正常做完（`paused`、`failed`、`interrupted`），没有时 `null`；运行进行中是 `null`（暂停中除外，暂停优先）——「做完了」是 `quiescent` 且没有 `stopReason`；还有 `status`（`idle`/`running`/`paused`/`failed`/`interrupted`）、`busy`、`run`（运行中，含等待审批、整理上下文）、`pendingWake`、`runningTasks`、`version`（`(state, stopReason)` 每变一次加一，只在内存里，重启后从 0 重新起）、`since`（进入当前 `(state, stopReason)` 的时间；运行时第一次算到某个成员时不知道是什么时候进入的，按成员创建时间算）、`quietMs`（距 `since` 的毫秒数）、`settled`（`quiescent` 且进入以来已过 `quietMs`，默认 0，最多 60000）。`quiescent` 是派生出来的、不等静默窗口：运行一结束就成立；定时提醒、缓存过期前整理的定时器不算工作，外部事件从收下到投进时间线之前也不算 |
| `GET /v1/members/:memberId/work/wait?quietMs=&timeoutMs=&sinceVersion=` | 同上，但一直等到成员停下来才返回（长轮询）：停下来 = `settled`（`quiescent`），或者没在运行且有 `stopReason`（`paused` / `failed` / `interrupted`，不会再自己跑；这种不用等 `quietMs` 或 `timeoutMs`，返回的快照里 `settled` 可能仍是 `false`——比如失败后还有没看过的内容、或还有后台任务——要同时看 `stopReason`）；到 `timeoutMs`（默认 60000，最多 240000 毫秒）返回那一刻的快照。给了 `sinceVersion` 时只等 `version` 比它大的那次停下（负数按 0，不是整数报 400）：先拿一次停下的快照、把它的 `version` 记下来 → 追加输入 → 再等；超时的快照里 `quiescent` 仍为 `true` 但 `version` 没变，说明什么都没发生。`version` 只在内存里、重启后从 0 重新起，`sinceVersion` 不能跨运行时重启用。等成员停下来（脚本、基准测试）用它，不要自己拼状态和全局 `revision`；`state` 变了会发 `work.changed` 事件 |
| `POST /v1/members/:memberId/pause` | 暂停 |
| `POST /v1/members/:memberId/resume` | 解除暂停。只有从已暂停转为未暂停才登记一次主动恢复 |
| `POST /v1/members/:memberId/retry` | 立即新开一次回复运行，处理最近的失败或中断。网页传 `{ runId }`，当前停止记录已变更时返回 409 `retry_conflict`。旧客户端可省略该字段。暂停、正在运行、文件操作未完成、整理冷却阻止回复或无待处理内容时返回 400 |
| `PUT /v1/members/:memberId/scheduled-retry` | `{ minutes, expectedRevision }` 创建或改期。`minutes` 为正整数，创建传 `null`，改期传现有版本。返回 `{ scheduledRetry: { createdAt, dueAt, revision }, now }`，时间均为 UTC 毫秒。创建限未暂停且有待处理的失败或中断成员，可在整理冷却期间创建。已有计划可在运行、空闲或暂停时修改 |
| `DELETE /v1/members/:memberId/scheduled-retry` | `{ expectedRevision }` 取消当前版本，返回 `{}`。计划已无时重复取消成功。改期或取消遇到不同版本时返回 409 `scheduled_retry_conflict` |
| `GET /v1/members/:memberId/runs?limit=&endedAfter=` | 最近的运行，包含状态、原因、起止时间、请求次数和成功请求的 Token 合计；`waitedMs` 是只在等审批的时间（毫秒），用时是结束减开始再减掉它，见运行时设计「运行用时」。给了 `endedAfter`（毫秒，含）时只返回在这之后结束的，进行中的不返回：网页端按时间线已加载的第一条内容取，进行中的那次运行的统计在 `member.activity` 的 `run` 里 |
| `GET /v1/members/:memberId/runs/:runId/diagnostics?after=&limit=&kind=&requestId=&recovered=&display=` | 返回 `{ requests, nextAfter }`。只列本次运行的异常请求和发生过自动重试的请求。按请求 ID 升序，使用上一页 `nextAfter` 继续读，末页为 `null`。默认 20 项，最多 100。可按 `response` 或 `optimization` 过滤，可重复传 `requestId` 选择整理卡片对应的请求。沿用鉴权，只读该成员所属运行，软删可读。`recovered=1` 只取异常重启时被中断的整理请求。`display=1` 只分页返回有结构化原因、异常用量或可查看经过等信息的请求，省略该参数时保留原有查询范围 |
| `GET /v1/members/:memberId/timeline` | 时间线，按先后排：默认从头取；`after=<条目 ID>` 取这条之后的，`before=<条目 ID>` 取这条之前最近的一页；`limit` 每页条数，默认 100，最多 500。消息条目带上消息内容，模型输出和工具结果带上所属运行。摘要（`summary`）的 `summary.counts` 是它代替了哪些内容，压缩时的删除记录（`kind` 是 `pruning`）的 `pruning.counts` 是这次删掉了哪些内容，都按种类数：`summaries`、`messages`、`thinking`、`outputs`、`calls`、`events`（种类见运行时设计第 5 部分「压缩」）。摘要的 `summary.rangeText`、没放进上下文的内容的说明（`kind` 是 `omission`）的 `omission.rangeText` 是上下文里写的时间范围，如 `2026-11-01 10:02 到 2026-11-01 11:40（America/Chicago，UTC-06:00）`，写下时按当时的时区定下，之后不改；`startTime`、`endTime` 是两端的时刻。压缩后放回的计划说明（`kind` 是 `plan`）的 `plan.items` 是当时的计划，写法和 `GET /v1/members/:memberId/plan` 的 `items` 一样。压缩记录（`kind` 是 `optimization`）见下。每个条目有全局唯一的 `itemId`，还有按成员从 1 开始递增的 `contentNumber`；上下文里的内容编号、摘要锚点和压缩方案用 `contentNumber`，分页仍用 `itemId`。每个条目的 `contextState` 是它在不在上下文里：`visible` 在上下文里，`summarized` 被摘要代替，`pruned` 被删掉，`omitted` 没看过的内容太多时拿出了上下文，`unreturned` 是没有实际产出、没带回上下文的一轮（见运行时设计第 5 部分「上下文里的先后」）。收到的内容带着时间时有 `time`：`{ text, at, timeZone, full }`，`text` 是上下文里内容编号后面的那段（如 `时间：2026-11-05 14:23`），`at` 是写下的时刻，`full` 是不是完整的时间（带星期、时区和偏移）；不带时没有这一项，见运行时设计第 5 部分「时间」 |
| `POST /v1/members/:memberId/timeline` | 直接对 AI 成员说话，见下 |
| `GET /v1/members/:memberId/timeline/:itemId/attachments/:index` | 取回直接说话带的附件；附件内容已丢失（资源文件读不到）时返回 404 |
| `GET /v1/members/:memberId/context` | 上下文用量，见下。只读在上下文里的条目的形状，每个单元的估算有缓存：运行时不为每次查询重读全部内容 |
| `GET /v1/members/:memberId/context/preview` | 现在如果请求一次，会发给上游的上下文预览：只读，按正常请求前的同一套逻辑拼快照、上下文和工具，不创建 `model_requests`、不写时间线、不调用上游。返回 `{ preview }`，里面有成员、生成时间、逐项输入、工具列表和按模型能力处理后的图片占位；`toolTokens` 与 `tools` 一一对应，`toolsTokens` 是其合计。`totalTokens` 为逐项原始粗估加工具，图片按目标实际形态估算；`calibratedTokens` 为当前对话预计占用，同快照、同范围时等于上下文环的 `usedTokens`，可选 `contextWindow` 为当前窗口。`calibrationBasis` 保留四种枚举：`anchor` 以本进程成功普通请求的实报为基准，`record` 以重新核验的持久化实报为基准，`scaled` 按整理后可验证的保留范围估算（不是倍率），`estimate` 按当前内容重算；模型配错时仍返回上下文，`model` 和 `prompt_cache_key` 照常保留，只缺模型相关的 `max_output_tokens` |
| `POST /v1/desktop/restart-intent` | 桌面端安装更新前的重启确认：暂停开始新的运行（已经开始的运行和后台任务继续，收到的消息照常入队），返回这次确认的快照 `{ snapshot }`，有效 5 分钟；重复调用会作废上一次的确认 |
| `DELETE /v1/desktop/restart-intent` | 用户选了「稍后」：取消重启确认，恢复被暂停的运行；没有确认时照常返回 |
| `POST /v1/desktop/restart-intent/confirm` | `{ "snapshotId": "..." }`：确认立即重启；确认过期、已经不是当前快照时报 400（`restart_intent_expired`） |
| `GET /v1/usage?memberId=&since=&until=&groupBy=` | 模型用量：`{ usage }`，顶层是合计（`requests`、`inputTokens`、`cachedTokens`、`outputTokens`）和 `failedRequests`（失败和停止的逻辑请求数，不含进行中的请求，Token 不计入合计），`groups` 是拆开的明细。`groupBy` 是 `model`（默认，每项带 `provider`、`model`）或 `member`（每项带 `memberId`），每项都有 `key`、成功数、输入、缓存读取、输出及各自报告数，可选缓存写入和普通输入明细见下文。`memberId` 只看一个成员，不传是整个运行时；`since`、`until` 是毫秒时间戳，含头不含尾。合计使用模型服务报告的成功请求用量。上下文占用是另一项估算，实际费用以服务商账单为准 |
| `GET /v1/usage/overview?range=&timeZone=&granularity=` | 用量看板：`{ usage }`。`range` 为 `today`、`24h`、`7d`、`30d` 或 `all`；`timeZone` 必填且是合法的 IANA 时区；`granularity` 是 `auto`（默认）或 `hour`、`day`、`week`、`month`、`year`，参数非法返回 400。口径：`requests` 只算 `completed`，`failedRequests` 只算 `failed` 和 `stopped`，进行中的不算；`inputTokens`/`cachedTokens`/`outputTokens` 只算 `completed`，`cachedTokens` 是输入里命中缓存的部分；`totals` 是当前范围合计，`previous` 是上一个同样的本地日历长度周期的合计（`all` 时为 `null`）；`byKind` 固定两项 `response`（对话回复）和 `optimization`（上下文整理），是当前范围内只算 `completed` 的请求和 Token（`failedRequests` 另计）；`models`、`members` 是当前范围内只含 `completed` 的分组，沿用 `/v1/usage` 的结构，只有 `models` 的各项可额外带 `outputSpeed`（见下文）。窗口：设本地今天零点为 T、当前时刻为 now，`today` 为 `T` 到 now，上一周期为本地昨天 00:00 到昨天同一本地钟点；`24h` 为当前本地整点往前 23 小时到 now（整 24 个小时桶），上一周期是再往前 24 小时；`7d` 为 `T-6 天 00:00` 到 now，上一周期为 `T-13 天 00:00` 到 `T-7 天` 的同一本地钟点；`30d` 为 `T-29 天 00:00` 到 now，上一周期为 `T-59 天 00:00` 到 `T-30 天` 的同一本地钟点；`all` 的 `since`、`until`、`previousSince`、`previousUntil`、`previous` 都是 `null`。`series` 每点带 `{ start, end, requests, failedRequests, inputTokens, cachedTokens, outputTokens, inputReports, cachedReports, outputReports }`，`end` 是同一时区下一个本地桶边界（不含）；当前范围有空桶也补零，`all` 从最早一条 completed/failed/stopped 请求所在桶到当前桶（系统时间往回拨过、请求都晚于当前时刻时到最晚一条请求所在桶），没有已结束的请求时 `[]`；`totals`、`byKind` 由各桶相加得到，`all` 时最后一个桶没有上界，所以各桶之和就是全部。`start`/`end` 始终是完整的本地桶边界（`end` 不含）；非 `all` 时首尾桶的数字只统计窗口内的请求，边界不裁剪到窗口。`hour` 是本地小时（每小时一桶，夏令时回拨那天 `today` 有 25 个小时桶）；`day` 是本地自然日（夏令时切换日 23/25 小时），`week` 从周一，`month` 从 1 号，`year` 从 1 月 1 日；`auto` 对 `today` 和 `24h` 用小时，其余按跨度 ≤45 天用日、≤180 天用周、≤240 个月用月、更久用年；显式粒度超过 240 个桶时自动降级（`hour` 按 `auto` 的规则重选，其余 day→week→month→year）并返回实际 `granularity`，`year` 最粗不再降级；响应里的 `granularity` 是实际采用的粒度。当前范围和上一周期由运行时按 `timeZone` 的本地日历计算 |
| `POST /v1/members/:memberId/optimize` | 手动压缩一次：运行中、历史不满 48k（上下文长度的 60% 更小时按它算）、或者没有能处理的内容（全是最近的内容）时拒绝 |
| `GET /v1/members/:memberId/idle-compaction` | 缓存过期前整理的状态 `{ idleCompaction }`：`enabled`、`tokens`、`idleMinutes`（成员现在的设置）；`chance`（这次运行之后还有没有机会）；`idleSince`（从什么时候开始计时，即最后一次运行结束的时间，毫秒时间戳，运行中或没有机会时是 `null`；后台任务在跑不影响计时）；`outcome`（机会用掉时的结果，没有时是 `null`）：`{ kind: "compacted", status, error }` 整理了一次（`status` 是 `completed`、`failed` 或 `stopped`；整理进行中还没有结果，是 `null`），或 `{ kind: "skipped", reason }` 到时间时没有整理（`reason`：`off` 开关没开、`below` 没到阈值、`nothing` 没有能处理的内容、`cooling` 压缩失败后的冷却时间里、`paused` 已暂停、`model` 模型配置不可用、`barrier` 等更新重启的确认、`missed` 漏了检查、`late` 计时已超过 K 分钟才改设置）。规则见运行时设计第 5 部分「缓存过期前整理」 |
| `PUT /v1/members/:memberId/idle-compaction` | 改缓存过期前整理的设置，写回 `member.json`：`{ "enabled": true, "tokens": 200000, "idleMinutes": 25 }`；`tokens`、`idleMinutes` 可以不写（用默认值）；写了必须是整数，`tokens` 8 万到 100 万，`idleMinutes` 3 到 1440。返回 `{ member }`。写错时返回 400，什么都不改 |
| `GET /v1/resources?id=<资源 ID>` | 取资源文件，比如工具结果里的图片 |

运行列表与 `activity.run` 使用相同的步数和用量口径。

- `requestCount` 是本次运行的逻辑请求总数，包含进行中的请求。`endedRequests` 是其中已结束的数量，`successfulRequests` 只统计 `completed`。整理重问另计一步；旧版格式降级产生的请求也计入步数。
- `automaticRetries` 统计实际开始的自动重试，`responseRetries` 只统计回复请求的自动重试。等待重试时不增加次数，历史记录缺少次数时不补猜。自动重试不增加步数，重试成功只累计最终成功那一次的用量。
- `inputTokens`、`cachedTokens`、`outputTokens` 分别累计成功请求报告的输入、命中缓存的输入和输出。`inputReports`、`cachedReports`、`outputReports` 分别统计报告该项的成功请求数。明确报告的零也算一次。失败、停止和进行中的请求都不影响合计及完整性判断。
- 运行列表与 `activity.run` 可带 `outputSpeed: { outputTokens, durationMs, requests }`，分别为可计时的成功请求的实报输出总量（已含思考）、输出总毫秒数、样本次数。运行中每完成一次请求更新，含中途整理；平均速度是 `1000 × outputSpeed.outputTokens / outputSpeed.durationMs`（t/s），不是整次运行的输出除以墙钟时间，也不是各步速度的算术平均。无有效样本时省略该对象。`outputSpeed.requests / successfulRequests` 表示覆盖情况，不要用全部请求的输出合计去除部分计时。
- 计时只看最终成功尝试。以运行时单调时钟在 SDK 收到首个 `response.output_item.added`（`reasoning`、`message`、`function_call`）时开始；缺少该事件时，首次非空的思考、思考摘要、文本、拒绝或函数参数增量也可开始。收到 `response.completed` 时结束。反映客户端观测到的输出阶段，不是服务端内部解码时间。没有有效起止、窗口短于 50 ms、思考不可观测但有思考项或报告正思考量、没有正输出实报时均不计入速度。旧记录不回算。
- 用量看板的 `models[].outputSpeed` 与运行记录的 `outputSpeed` 结构和算法相同，按供应商和模型分别合计当前窗口内的对话回复和上下文整理。计时覆盖率为 `outputSpeed.requests / requests`。没有有效计时样本时省略，不代表速度为零。通用 `/v1/usage`、成员排行、趋势点和各级合计不返回此字段。
- `/v1/usage` 和用量看板的合计、分组与趋势点沿用上述规则，成功数为 `requests`，失败和停止按逻辑请求计入 `failedRequests`。判断某一项是否完整时，将该项的报告数与成功数比较。报告数为零表示没有该项数据。输入及缓存都完整且输入合计大于零时，缓存命中率等于缓存合计除以输入合计。成功请求中仅部分返回某项时，已报告的数字仍可相加，显示时应注明是已知合计。

缓存读写明细适用于运行列表、`activity.run`、`/v1/usage` 和用量看板各级合计。`cachedTokens` 表示上游报告的缓存读取。新增字段均可选，某项没有有效报告时同时省略该项用量和报告数。明确报告的 0 仍参与统计。

| 用量 | 报告数 | 含义 |
|---|---|---|
| `cacheWriteTokens` | `cacheWriteReports` | `input_tokens_details.cache_write_tokens`，包含写入各档时长的输入 |
| `cacheWrite30mTokens` | `cacheWrite30mReports` | `cache_write_tokens_details.ttl_30m_tokens` |
| `cacheWrite12hTokens` | `cacheWrite12hReports` | `cache_write_tokens_details.ttl_12h_tokens` |
| `plainInputTokens` | `plainInputReports` | 每条成功请求的输入减去读取和写入，三者都有效且差值非负时才计入 |

输入已含缓存读写，分时写入是写入总量的细分。不能把这些数重复加到输入里。未命中输入包含缓存写入，不能直接按普通输入计价。各字段独立计算覆盖数，缺报时不要通过不同样本的合计做减法。旧记录不回填推测值。异常请求明细可以带相同的单次用量字段，失败和停止仍不计入成功用量。

整理记录的 `requests[]` 在成功时可带上述单次用量以及 `cacheDiagnostic`。`type` 可为 `cache_hit`、`cache_miss`、`comparison_response_not_found` 或 `unavailable`。上游拒绝可选对比参数后回退成功记为 `unsupported`，请求了对比但没有可识别的结果记为 `not_reported`。未请求且没有诊断时省略。只有 `cache_miss` 可带 `reason`（上游标准原因枚举）、`missedTokens`（预计受影响的输入量）、`reusableTokens`（对照前缀长度）。对比失败不代表实际命中为零，实际读取量以 `cachedTokens` 为准。不会返回用于发起对比的上一次响应 ID。

例如，前 10 步成功，第 11 步自动重试 2 次仍失败。结束后 `requestCount` 和 `endedRequests` 均为 11，`successfulRequests` 为 10，`automaticRetries` 为 2。即使最后一次失败返回用量，合计和命中率也只采用前 10 步的数据。

运行列表中的诊断摘要供客户端决定是否展示详情。列表依据请求状态、分类、重试次数等摘要，必要时按请求主键检查尝试记录是否存在。展开后才批量读取当前页的尝试，解析证据和重试决定，过滤不安全或无效的字段。

- `hasResponseDiagnostics` 表示存在异常或发生过自动重试的回复请求。`hasResponseDetails` 表示可以展开查看回复请求信息。已知失败类别即可展开，无需存在 HTTP 状态或错误码。只有重试次数、没有经过或其他可展示信息时，该标记为 `false`。`recoveredOptimization` 表示重启时发现此前中断且没有整理卡片的请求，`recoveredOptimizationRetries` 只数这些请求的重试，`hasRecoveredOptimizationDetails` 标识是否有可展示的整理明细。
- 运行、成员状态及整理记录可带 `issue`。`category` 表示模型调用的失败类别，`code` 表示本地原因，例如缺少默认模型、请求准备失败或中断后结果不明。可选的 `retryReason` 说明重试决定，`issue.automaticRetries` 仅表示相关请求已执行的自动重试次数。按结构化原因展示提示，避免从错误文案推断。等待超过上限且终止运行时，`retryAfterAt` 给出服务商建议的最早重试时间，`null` 表示超出可显示范围。

诊断详情中的 `step` 是该请求在本次运行中的实际步骤序号，从 1 开始，筛选和分页不会重新编号。每项还给出请求的供应商、模型、起止时间、`attemptCount`、配置窗口 `contextWindow`、原始粗估 `estimatedInputTokens` 和已实际发送的 `bodyBytes`、`imageCount`、`imageBase64Bytes`。JSON 字节用 UTF-8 计算，不含 HTTP 头。Base64 按实际输入中的图片重复次数累计。同一次发送尝试的图片内容、计量和字节统计来自同一份读取结果。资源在读取后变更，不影响这次尝试；重新构造请求时重新读取。逻辑请求的 `inputTokens`、`cachedTokens`、`outputTokens` 分别记录最终响应实际报告的字段，失败终态也保留，缺失为 `null`。`attemptCount: null` 表示旧记录未知，`0` 表示准备阶段已结束而未调用客户端。尝试行包含起止时间、状态、结构化分类及来源、脱敏摘要和保存的重试决定。`interrupted` 表示运行时重启时发现尝试尚无终态，结束时间保持未知。恢复收尾的逻辑请求以 `retryReason: "runtime_interrupted"` 标记。尝试各自返回实际调用的 `provider` 和 `model`，旧记录未知时为 `null`。请求主表的归属取最后一次实际调用，成功用量只计入成功尝试的模型。

新请求还可返回最后一次实际尝试的 `predictedInputTokens`（发出前预计输入）、`inputBudgetTokens`（装载校验值）、`estimateVersion`、`estimatePartial`（1 表示分段，0 表示未分段）、`estimateBasis`（同预览四种来源）和 `estimateReason`（`exact` 完整、`append` 追加、`retained` 保留、`segment` 分段、`first_question` 纠错沿用本轮首问、`environment` 目标不同、`unverified` 证明不符、`no_report` 无有效依据）。未发出或旧数据缺少的字段为 `null` 或省略。`reasoningTokens` 是上游生成输出中的思考明细，未报告为 `null`，明确的 0 保留。仅同次 `0 ≤ reasoningTokens ≤ outputTokens` 可相减求非思考输出；明细不另加到用量。内部环境和回放证明不返回。

尝试的 `evidence.transport` 可带 `connectionEstablished`、`connectionReused`、`requestBodySent`、`responseHeadersReceived`、`firstEventReceived`、`outputStarted`、`completedReceived`（是否观测到对应阶段），以及 `firstResponseMs`（从发起 fetch 到收到响应头）、`transportErrorCode`（白名单内的底层错误标识）。字段缺失表示未知，不从耗时猜测。`requestBodySent` 只说明客户端发完正文，不代表上游确认；`completedReceived` 只表示收到完成事件，不代表内容校验通过。重试成功时若有完成事件，可在已有尝试行中看到对应证据；`recoveredAfterCompleted: true` 表示在完整终态后断开，校验通过并保留了结果。网络错误码与服务商提供的 `evidence.code` 分开，不参与重试分类。

`GET /v1/member-states` 返回 `states`，每个 AI 成员一项：

- `status`：`idle` 空闲、`running` 运行中、`waiting_approval` 等待审批、`paused` 已暂停、`failed` 出错停止、`interrupted` 运行中断（包括尝试尚未确认上游结果）；后两种 `error` 提供安全的原因概述，有结构化依据时同时返回 `issue`。重试资格以 `retry` 为准。
- `scheduledRetry` 在所有状态下都返回。无计划时为 `null`。计划跟随成员，保留到改期、取消、软删除或一次到期检查。检查使用当时的立即重试资格。离线或更新确认期间，恢复调度后检查。计划本身不生成时间线条目。
- `retry` 提供 `runId`（当前可处理的停止记录，没有时为 `null`）、`canRetry`、`canSchedule` 以及阻止立即重试的 `problem`。上游建议时间仅供显示。
- `compactionCooldown` 仅冷却期间返回。`until` 是到期的毫秒时间戳，`blocksReplies` 为真时暂停自动运行及运行重试。为假时仍允许七成以下的回复。两种情况下均暂停自动整理，手动整理仍按原有条件判断。
- `state`：运行时算的工作状态：`running`、`optimizing`（整理上下文）、`waiting_tasks`（有后台任务在跑）、`pending`（有会唤醒它的内容还没处理）、`quiescent`（彻底空闲：没在运行、没在整理、没后台任务、没有待处理的内容；定时提醒不算）。变了由 `work.changed` 事件推来，带完整快照（和 `GET /v1/members/:memberId/work` 的一样）。
- `activity.calls[].sandboxInitializing`：工具通过审批后实际等待工作目录的沙箱就绪超过 300 ms 时出现，直接调用命令为 `true`，工具脚本为等待中的子调用 `callIndex` 数组（从 0 开始）。就绪、失败或取消时移除。只更新当前活动，不改变 `since`、审批状态和用时统计，不写入历史记录。
- `activity`：不在运行时是 `null`。运行时包含本次运行的开始时间、当前步骤 `phase`（`model` 请求模型、`tools` 执行工具、`optimizing` 整理上下文）和步骤开始时间 `since`。
  - `request` 可选，带 `requestId` 和已开始的 `attempt`。等待重试时还带 `retry.at`（毫秒时间戳）、`retry.maxRetries` 和 `retry.category`；失败时 `discard` 提示丢弃该尝试的增量。
  - `output` 是当前输出项：`reasoning` 思考、`text` 文字或 `call` 工具调用（可带工具名 `name`）。回复与整理共用上文计时的有效信号：`added` 或该项首个非空增量，只有函数参数增量时可能没有工具名。尚未观测到输出时为 `null`；仅收到响应头、创建或进行中事件不算输出，不推测隐藏思考。
  - `request.streaming` 表示本次尝试已经开始输出。每次新尝试重置 `output` 和 `streaming`；类型或工具名改变时更新活动，不改变 `since`，不逐字推送活动。整理中的 `run.delta` 只发思考，不发方案正文。
  - `calls` 是正在执行的调用（工具名和参数，参数里的长文字截短）。`optimizationRequest` 是整理上下文时的第几次请求（`1`，第一次的方案不合规或减少量过小时重新请求为 `2`）。`optimizationRequests` 按先后列出这一轮已经完成的请求，包含请求 ID、思考、输出原文、不合规的地方、已执行的重试次数和成功请求的用量；不含进行中的请求，不在整理时是空数组。
  - `run` 是这次运行到现在为止的统计：运行 ID、种类、开始时间、请求次数、输入 token、其中命中缓存的、输出 token 等。每次请求完成时更新，回复运行中途的压缩请求也算进这次运行，Token 合计只统计成功请求。

桌面端的重启确认快照只列会被中断的工作，不带工具输出、终端画面和消息正文：

- `members`：正在运行的成员，`phase` 是 `model`、`optimizing` 或 `tools`，`waitingApproval` 是否在等审批，`since` 是这一步开始的时间。
- `tasks`：正在跑的后台任务，带成员、工具名和开始时间。
- `terminals`：还在运行的终端，带标题、当前目录、谁在操作和创建者。
- `busy`：三类里有没有一项；`expiresAt` 是这次确认的失效时间。终端也会随运行时一起关掉，所以只有终端时 `busy` 也是 `true`。

时间线里的压缩记录（运行时设计第 5 部分「压缩」里的「压缩记录」）：`kind` 是 `optimization`，后面紧跟着这次压缩生效的对记忆的修改、摘要、删除记录和放回的计划说明（出错、停止时没有）。`optimization` 里：

- `trigger`：什么时候压缩的，`before_request` 运行中请求前、`after_run` 运行结束时、`manual` 手动、`idle` 缓存过期前整理。
- `status`：`completed` 完成、`failed` 出错、`stopped` 停止；`error` 是出错、停止的原因，完成时是 `null`。
- `startedAt`、`endedAt`：开始和结束的时间。
- `estimate.before/after` 是对话全部内容的原始粗估，不是触发值或整理请求用量。`estimateVersion` 可选。`contextUsage` 可选，`before` 和 `after` 分别记录当时对话的 `estimatedTokens`、`basis`、`provider`、`model`、`window` 和可选 `budgetTokens`。失败或停止时后值为 `null`。只有同模型同窗口的有效前后值可直接比较；旧记录不倒填。自动整理线是对话窗口的 70%，手动、空闲及独立预算拦截不表示已达七成。
- `compactionModel` 可选，记录所采用方案的 `provider`、`model`、`reasoning`（不指定时为 `null`）和 `source`（`conversation`、`global`、`custom`）。失败记录使用最后一次准备的整理模型。自动重试可以按当前配置换模型，各次尝试的供应商和模型可从请求诊断查询。引用无法解析时，错误写入 `error`。
- `compactionRatio` 是采用的整理请求实报输入与其原始粗估之比，仅用于相同计量目标的整理装载保护。旧字段 `conversationCalibration` 仅为兼容，`ratio` 不再写入，也不用旧比值恢复对话。
- `compactionOverflow` 仅在上游明确拒绝过长输入且该轮失败时出现。`window` 为本轮压缩模型窗口，`firstEstimate` 为本轮首请求的原始估算，含工具、任务说明和实际带上的历史。下次同一成员使用同一计量目标、估算版本和窗口时，首请求估算最多取该值的八成。中止及其他错误不覆盖这条记录，后续成功整理取得有效 `compactionRatio` 后改用实测依据。
- `partialTokens` 仅分段时出现，是该段首问含工具、固定区和任务说明的原始粗估。不是 `estimate.before`，也不是纠错请求的分母。
- 单问可含 `outputDurationMs`（成功尝试的输出耗时，毫秒；与运行速度按相同规则配对实报输出）、`predictedInputTokens`、`inputBudgetTokens`、实际 `target`（`provider`、`model`、`window`）和 `reasoningTokens`。没有预测时不从实报推算。按 `requestId` 对照各问，输入、输出独立计算报告覆盖和合计；合计不是某一次的占用。`appliedRequestId` 指最终采用的方案，可能是回退的首问。
- `hasDiagnostics` 标识本次整理是否有可展示的请求明细。`requests` 各项的 `status` 描述模型请求的结果。整理记录中的用量按请求成功与否汇总，与方案是否采用分开判断。旧版格式降级前失败的请求计入步数，其用量不计入合计。
- `requests` 按首次整理和重新整理的顺序记录，最多两项。最早一组和固定内容超出整理预算时会记录失败，数组为空。`requestId`；`reasoning` 思考的文字（摘要，没有摘要时是原文，都没有时是空字符串；失败或停止的尝试不写入正式思考）；`output` 输出的原文，没收到时是 `null`；`problems` 不合规的地方，有第二次请求时按采用的方案判断。首份存在结构或压缩问题时整份未执行，第二份的合规压缩操作可以执行。回退第一份时第二份整份未执行；`automaticRetries` 是已实际开始的自动重试数，`formatFallbackRequestIds` 保留旧版格式降级前失败的请求 ID，`retries` 是兼容字段，接口返回空数组，展示时使用结构化信息。尝试明细从关联 `runId` 查询。`inputTokens`、`cachedTokens`、`outputTokens` 仅显示成功请求报告的用量，失败、停止或没报告该项时为 `null`。

- 整理首问和纠错与普通对话一样，不发送 `text.format`，不因上游拒绝输出格式而另发请求。末尾的 `developer` 任务说明以文本给出输出类型定义和结构示例。示例中的字母表示内容编号，实际方案必须是合法 JSON，操作数量和分组由本次内容决定。运行时校验返回的方案，不执行其中的工具调用。输出不是合法 JSON 或试图调用工具时，若预算允许会附上校验反馈重问一次。
- 新的整理方案要求 `ops` 和 `memory` 两个数组。`ops` 至少有一项 `summarize` 或 `prune`，每项的 `ids` 是非空的正整数数组。校验时仅兼容去掉首尾空白后不带前导零的纯十进制正整数字符串，不从其他文字中提取编号。编号格式不合法、触及保护区或分段范围外的内容时，整项操作无效。`memory` 默认填 `[]`，最多 4 项 `memory_add` 或 `memory_replace`。任一记忆操作无效或整组超限时，跳过整组记忆修改，用可选的 `memorySkipped` 标明。记忆问题不单独触发重问，也不影响压缩方案的采用和回退。没有可用压缩操作时两组都不执行。`output` 始终保留收到的原文，包括不合规输出。历史记录可能只有一个混合的 `ops`，只用于查看。
- 每份方案独立计数：同项重复、重复摘除、同项已选组完整覆盖的内部编号可以直接去除。无法确认归属的编号在首问要求纠错，第二份最多过滤 1 处；去掉后为空的操作无效。以上错误按实际出现次数合计最多 3 处，超过任一上限整份拒绝。组内编号不能代替未选中的组，也不跨操作认领。多个摘要或摘要与摘除指向同一组时（包括一项只引用其内部编号），所有直接冲突的操作都无效，与顺序无关。按最终操作集合校验摘要长度和旧摘要处理要求，未达标不执行整份方案。
- 可选的 `numberCorrections` 单独记录校验时自动修正的每次编号错误：`number` 为原编号，`kind` 为 `duplicate`（重复）、`covered`（同项已覆盖，`group` 为所属组编号）或 `missing`（纠错仍有缺号）。是否采用仍看本轮结果和 `appliedRequestId`，不改写原始输出。
- 第一次请求记录的可选 `retryMode` 表示重问时追加的内容。`full` 带回输出和纠正提示，`feedback_only` 只追加提示，`context_only` 用于纯记忆错误，只追加压缩指令并禁止第二份方案修改记忆。普通纠错仍允许提出最多 4 项记忆修改，最终只采用同一份方案。`problems` 按类型汇总，编号问题每类按首次出现顺序去重，最多列出 30 个，并标明总数和未列出的数量。可选的 `problemCount` 给出未修正问题的实际发生次数，整体诊断不另计。
- 每次请求可另带 `retryReason`（合规但预计减少量小的重问提示）和 `error`（该次请求失败时的通用提示）。有备选时，`appliedRequestId` 指明实际采用的请求，`fallbackReason` 说明为何回退。回退时第二份方案整份未执行。历史记录尽量按归属的模型请求核对状态。
- `lowReduction` 仅在采用低压缩方案时写，`freedPercent` 和 `afterPercent` 是预计减少比例和整理后窗口占比的整数百分数。`completed` 表示已应用操作，`stopReason` 可另记仍需整理的原因。`schedule` 保存失败数 `failures`、连续不足数 `shortfalls`、冷却期限 `until` 和 `blocksReplies`、被拦的输入位置 `blockedThrough` 和该批是否已自动恢复 `recovered`。以上字段均可省略。整理达标或实际应用后估算变短会清除失败次数。仍需整理且未缩短时，保留已有失败次数，本轮不另计失败。上一批读完后，新积压的待办可独立获得一次到期恢复机会。

放回计划的时间线项 `plan` 继续提供 `items`，可选 `text` 是放回时写好的完整说明，含上次修改和本次整理时间、经过时长及原计划 JSON。

直接对成员说话 `POST /v1/members/:memberId/timeline`：

- `{ "text": "...", "attachments": ["<附件 ID>"] }`，文字和附件至少有一样。附件和发消息一样先上传拿到 ID，最多 10 个。
- 这段话不属于任何私聊或群聊，进时间线并唤醒成员；成员正在运行时，下一次请求模型时带上。在上下文里的写法见运行时设计。
- 返回新的时间线条目 `item`；条目的 `input.attachments` 是附件信息。

上下文用量 `GET /v1/members/:memberId/context` 返回 `{ context }`：

- `contextWindow`：上下文长度。
- `usedTokens`：当前对话预计占用。相同计量环境下核验最近一次有效普通请求的实际输入前缀，使用整包实报加未覆盖尾部；最新完整回放输出可由该次输出实报替代一次，编号、结果、图片和未读消息另计。整理后，按可验证的原样保留范围估算，完整历史输出可逐组替代；原输入低估差额只补一次，只有保留部分以原实报为限。新摘要及新增项另计。证明缺失、固定区改写或换模型时按当前内容重算，不从旧倍率恢复。预算校验独立，不能把预计值视为实际计费或硬上界。
- 基础估算自 `estimateVersion: 4` 起，对完整同源密文回放，优先用成功请求的 `reasoningTokens`（含 0）。缺少明细但有可信的正整数 `outputTokens` 时，按 `max(0, outputTokens - 正文估算 - 工具调用估算)` 反推；编号、工具结果及占位不参与扣减。整组思考量只列在最后一条密文上，其余列 0。推算值不回填请求用量，不改变计费。
- 无可信实报、明细与总量矛盾、回放不完整或明密混合时，每条密文按 `ceil(max(0, floor(UTF-8 字节数 × 3 / 4) - 650) / 48)` 估算；明文和跨模型转换按实际回放内容计。整包输入、完整输出已经覆盖的部分不再叠加思考量。旧版整包校准不复用，历史请求的思考明细和总输出仍可用于重算。
- `categories`：各部分的用量，按估算的比例分摊，加起来等于 `usedTokens`。`system` 规则、成员设定、运行环境和通讯录；`tools` 工具定义；`memory` 记忆；`incoming` 收到的内容；`toolCalls` 工具调用和结果；`outputs` 输出的文字和思考；`summaries` 摘要。
- `historyTokens`：后四项的合计，也就是能压缩的部分。
- `optimizeProblem`：现在不能手动压缩的原因，能压缩时是 `null`。

## 对话和消息

| 接口 | 说明 |
|---|---|
| `GET /v1/members/:memberId/conversations` | 这个成员的对话列表 |
| `GET /v1/members/:memberId/conversations/:kind/:targetId/messages` | 对话里的消息：`kind` 是 `direct`（`targetId` 是对方成员 ID）或 `group`（群聊 ID）。默认最新一页；`before=<消息 ID>` 往前翻，`after=<消息 ID>` 往后翻，`around=<消息 ID>` 取这条消息前后各一段；`limit` 每页条数 |
| `POST /v1/members/:memberId/conversations/:kind/:targetId/read` | `{ "throughMessageId": 123 }`：这条及之前的消息标为已读 |
| `GET /v1/members/:memberId/messages/search?q=…` | 在这个成员能看到的消息里搜：空格分开的词都要包含，不分大小写，新的在前；`before` 往前翻页 |
| `GET /v1/messages/:messageId` | 单条消息 |
| `POST /v1/messages` | 发消息，见下 |
| `POST /v1/attachments?name=<文件名>` | 上传附件，请求体是文件内容；返回 `attachment`，它的 ID 用在发消息的 `attachments` 里 |
| `GET /v1/messages/:messageId/attachments/:index` | 取回消息的附件 |

发消息 `POST /v1/messages`：

```json
{
	"senderMemberId": "M_...",
	"target": { "kind": "direct", "memberId": "M_..." },
	"text": "...",
	"mentions": ["M_..."],
	"attachments": ["<附件 ID>"]
}
```

- 群聊的 `target` 是 `{ "kind": "group", "groupId": "G_..." }`。
- `mentions` 只用于群聊，`"all"` 点名所有人。
- 一条消息最多 10 个附件，图片每张不超过 20 MB，其他文件不超过 50 MB。带了附件时 `text` 可以为空。

消息的 `external`：真人成员代发的外部事件是 `{ source, meta }`（来源和事件的 meta），其他消息是 `null`。这种消息只由外部事件的路由发出，接口发的消息没有。

## 群聊

| 接口 | 说明 |
|---|---|
| `GET /v1/groups` | 没解散的群聊 |
| `GET /v1/groups/:groupId` | 一个群聊 |
| `POST /v1/groups` | `{ "ownerMemberId": "...", "name": "...", "memberIds": [] }` 新建。只有创建者能加人、移出别人、解散，其他成员只能把自己移出 |
| `POST /v1/groups/:groupId/members` | `{ "requesterMemberId": "...", "add": [], "remove": [] }` 调整成员 |
| `POST /v1/groups/:groupId/dissolve` | `{ "requesterMemberId": "..." }` 解散 |
| `PUT /v1/groups/:groupId/members/:memberId/watching` | `{ "watching": true }` 设置 AI 成员是否关注这个群。关注只决定它什么时候被唤醒，是成员自己的设置，不需要 `requesterMemberId`；AI 成员自己用 `manage_group` 只能改自己的。状态变了时，在它的时间线里加一条群聊变动（`type` 是 `watched` 或 `unwatched`，`actorMemberId` 是 `null`，表示用户做的），让它知道 |

## 成员页

网页端成员页用的数据。分组是使用者自己整理列表用的，不进任何成员的上下文，见运行时设计第 8 部分「网页端的整理数据」。分组 ID 是 `L_` 开头。一个成员最多在一个分组里：移动到另一个分组就是从原来的分组里去掉。

| 接口 | 说明 |
|---|---|
| `GET /v1/member-overview` | 成员页每一行要显示的内容，见下 |
| `PUT /v1/members/:memberId/viewed` | `{ "itemId": 123 }`：使用者看到了这个 AI 成员时间线的哪一条。只往后记，比已记的小时不变。返回 `{ viewedThroughItemId }` |
| `GET /v1/member-sections` | 分组，按先后排：`sections`，每个 `{ sectionId, name, memberIds }` |
| `POST /v1/member-sections` | `{ "name": "...", "memberId": "..." }` 新建分组，排在最后；给了 `memberId` 时建好就把这个成员移进来。名字去掉首尾空白后不能为空、不能和已有的重复。返回 `{ section }` |
| `PUT /v1/members/:memberId/section` | `{ "sectionId": "..." }` 把成员移到这个分组（从原来的分组里去掉）；`sectionId` 给 `null` 表示从全部分组里移出。已经在那里时什么都不改。返回 `{ sections }`（全部分组） |
| `POST /v1/members/:memberId/workdir-section` | 把成员移到以它的工作目录命名的分组，分组不存在时新建、排在最后；已经在那里时什么都不改。成员没有指定工作目录时报错（400）。之后改工作目录和已有的分组没有关系。返回 `{ sections }`（全部分组） |
| `PUT /v1/member-sections/:sectionId` | `{ "name": "...", "memberIds": [] }`，都可以不给：改名，或者整个替换里面的成员（列出的移进这个分组，从别的分组里去掉）。成员要存在、没有彻底删除；重复的只算一次。返回 `{ section }` |
| `DELETE /v1/member-sections/:sectionId` | 删除分组，里面的成员不受影响 |
| `PUT /v1/member-section-order` | `{ "sectionIds": [] }` 调整分组的先后，要正好列出全部分组。返回 `{ sections }` |

分组名：

- 自己起的名字最多 20 个字。
- 绝对路径不受 20 个字的限制（工作目录所在分组用完整路径命名）：Windows 上是本地盘符路径（如 `E:\work\reman`），其他系统是 `/` 开头的路径。
- 路径名会折叠连续的分隔符、去掉 `.` 段、`..` 段退到上一级，并去掉末尾的分隔符。Windows 上 `/` 和 `\` 都是分隔符、统一成 `\`，所以 `E:\a\b`、`E:\a\b\`、`E:/a/b`、`E:\a\\.\b` 是同一个分组；其他系统上只有 `/` 是分隔符，`\` 是普通的文件名字符。
- 重名不分大小写。
- 启动时如果库里还有「一个成员在多个分组里」的旧数据，每个成员只留最后写入的那个。旧数据里没有加入时间可查，按成员和分组的关系写入的先后近似。

`GET /v1/member-overview` 返回 `members`，每个没有彻底删除的成员一项：

- AI 成员：`{ memberId, type: "ai", lastActivityAt, lastResult, hasNewResult }`
  - `lastActivityAt`：时间线最后一条的时间，没有时是 `null`。
  - `lastResult`：最近的结果，没有时是 `null`。发出的消息是 `{ kind: "message", at, target, text }`，`target` 和发消息的一样；直接输出是 `{ kind: "output", at, text }`。`text` 把空白合成一个空格，截到 100 字。
  - `hasNewResult`：使用者看到的那一条（`viewed`）之后，有没有新的结果。没看过时，有结果就算有。
- 真人：`{ memberId, type: "human", unreadCount, mentionCount, lastUnreadAt }`：它所有对话的未读数、其中点名它的数、最近一条未读消息的时间（没有未读时是 `null`）。

`?memberIds=a,b` 只算这几个成员（逗号分开，不认识的、彻底删除的不返回）。概览没有单独的事件：`timeline.appended`、`timeline.viewed` 来了补那个成员，`message.created` 补相关的成员，`conversation.read` 补读的那个真人，`member.changed` 补那个成员（新建的补进来，补取时没返回的是彻底删除了，从概览里去掉），只补变了的，不用重算全部。

## 定时

| 接口 | 说明 |
|---|---|
| `GET /v1/members/:memberId/reminders` | 成员的定时；`timeZone` 是运行时所在机器现在的时区 |
| `DELETE /v1/reminders/:reminderId` | 取消定时，在成员的时间线末尾追加一条变动说明，告诉成员定时已被取消，不唤醒成员 |

## 技能

| 接口 | 说明 |
|---|---|
| `GET /v1/skills` | 技能列表，不含正文，内置技能（包括覆盖内置的）在前，两组各按名字排；技能目录里和内置技能同名的 `overridesBuiltin` 是 `true`，新成员默认启用的 `defaultEnabled` 是 `true`；也列出读不出来的技能文件夹 |
| `GET /v1/skills/:name` | 一个技能：正文 `body`（SKILL.md 开头字段以后的原文）和文件夹里的其他文件 `files`（相对路径，不含隐藏文件） |
| `POST /v1/skills` | `{ "name": "...", "description": "...", "body": "..." }` 在技能目录里新建；和已有技能（包括内置技能）同名时报错 |
| `PUT /v1/skills/:name` | `{ "description": "...", "body": "..." }` 修改，SKILL.md 开头的其他字段原样保留 |
| `DELETE /v1/skills/:name` | 删除整个技能文件夹，也从新成员的默认技能里去掉（覆盖内置的技能删除后内置的还在，不去掉）。在用它的成员配置不变：还在用默认技能的成员先把当前的技能写进自己的 `member.json` |
| `PUT /v1/skill-defaults/:name` | `{ "enabled": true }` 设新成员是否默认启用这个技能；改之前还在用默认技能的成员先把当前的技能写进自己的 `member.json`。返回新的技能列表，和 `GET /v1/skills` 一样 |
| `GET /v1/skill-sources` | 常见的全局 agent 技能目录（`~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`）里的技能 |
| `GET /v1/skill-sources?path=<绝对路径>` | 这个文件夹里的技能：它本身是一个技能，或者每个子文件夹是一个技能 |
| `POST /v1/skills/import` | `{ "directory": "<技能文件夹>", "overwrite": false }` 把整个文件夹复制到技能目录，跳过隐藏文件和符号链接，最大 50 MB；已有同名技能时要 `overwrite: true` 才覆盖。把内置技能复制为自己的也用它 |

内置技能不能改、不能删。可导入的技能带 `problem`（不能导入的原因，没有时是 `null`）和 `exists`（技能目录里已有同名技能）。

## 自定义工具

| 接口 | 说明 |
|---|---|
| `GET /v1/custom-tools` | 自定义工具目录、`custom-tools.json` 的读取错误（`configError`，没有时是 `null`）、每一项的定义、配置和状态（`tools`），以及读不出来的文件夹（`issues`） |
| `PUT /v1/custom-tools/:name/config` | `{ "values": { ... } }` 整个替换这一项的配置：`text` 给字符串；`secret` 给字符串，`null` 沿用原来的；`service` 给 `{ "provider": "<供应商 ID>" }` 或 `{ "baseUrl": "...", "apiKey": "..." }`，`apiKey` 为 `null` 时沿用原来单独填的 key，`null` 是不配置。不检查必填，不全也能保存 |
| `PUT /v1/custom-tools/:name/disabled` | `{ "disabled": true }` 停用，`false` 启用。停用后调用都返回已停用，配置留着 |
| `DELETE /v1/custom-tools/:name` | 删除自定义工具目录里的文件夹（包括读不出来的）；配置留着 |

都返回新的 `GET /v1/custom-tools` 内容。每一项的 `values` 不给密钥原文：`secret` 和单独填的服务只给 `key: { set, undecryptable }`。`disabled` 为 `true` 的停用了。`problem` 是未配置的原因，没有时是 `null`；`undecryptable` 为 `true` 时有解不开的密钥，要重新填。`origin` 是 `builtin` 或 `own`，`overridesBuiltin` 为 `true` 的覆盖了同名的内置工具。

## MCP 服务器

| 接口 | 说明 |
|---|---|
| `GET /v1/mcp` | 配置文件路径、读取错误（没有时是 `null`），以及每个服务器的配置、状态和工具列表 |
| `PUT /v1/mcp/servers/:name` | 新建或修改：`{ "command": "...", "args": [], "env": {}, "cwd": null }`、`{ "url": "...", "headers": {} }` 或内置事件来源 `{ "builtin": "github", "env": {} }`（`github` 或 `feishu`）；`env`、`headers` 里值为 `null` 的沿用原来的值；不写 `disabled` 时沿用原来的 |
| `PUT /v1/mcp/servers/:name/disabled` | `{ "disabled": true }` 停用，`false` 启用。停用的不启动进程、不连接 |
| `DELETE /v1/mcp/servers/:name` | 删除 |
| `POST /v1/mcp/servers/:name/reconnect` | 重新连接；停用的报错 |

都返回新的 `GET /v1/mcp` 内容。服务器的 `env`、`headers` 只给名字，不给值；`undecryptableNames` 是加密保存、解不开的那些，要重新填写。状态是 `disabled`、`connecting`、`connected` 或 `failed`，失败时 `error` 写明原因。`channel` 为 `true` 的声明了 `claude/channel` 能力，是外部事件的来源（没连上过时是 `false`）。内置事件来源的 `builtin` 是 `github` 或 `feishu`，`transport` 是 `stdio`，`command` 是 `null`；其他服务器的 `builtin` 是 `null`。

## 外部事件

| 接口 | 说明 |
|---|---|
| `GET /v1/external` | 路由目录 `routesDirectory`、来源 `sources`、路由 `routes`，见下 |
| `GET /v1/external/log` | 事件日志，见下 |

`GET /v1/external` 的来源和路由：

- `sources`：是外部事件来源的 MCP 服务器（内置事件来源，和声明了 `claude/channel` 能力的），和路由的 `sources` 里写到的名字，按名字排。每项 `{ name, status, error, warning }`：
  - `status` 是 MCP 服务器的状态（`disabled`、`connecting`、`connected`、`failed`），另外有 `missing`（路由里写了，但没有这个 MCP 服务器）和 `not_channel`（连上了，但没声明 `claude/channel` 能力，不会推事件）。
  - `warning` 是来源最近的警告 `{ time, text }`：只算这次连上以后、24 小时以内的，没有时是 `null`。
- `routes`：每条路由 `{ name, code, sources, problem, lastRun }`，按名字排。
  - `sources` 是路由导出的来源；`problem` 是路由读不出来的原因（语法错误、`sources` 写得不对），这时 `sources` 为空。
  - `lastRun` 是这条路由最近一次处理事件的结果 `{ time, error }`，`error` 为 `null` 是正常；最近没处理过事件时是 `null`（运行时启动以来没处理过、日志里最近 1000 个事件里也没有）。

事件日志 `GET /v1/external/log`：

- 参数：`date` 哪一天（`YYYY-MM-DD`，默认最近有日志的一天）；`source` 只看这个来源的；`before` 只取这一天里这个位置之前的（上一页最后一条的 `offset`，翻页用）；`limit` 条数，默认 100，最多 500。
- 返回 `{ dates, date, entries, more }`：`dates` 是有日志的日期，新的在前；`entries` 是这一天的日志，新的在前，每项是日志的一行加上它在那天文件里的字节位置 `offset`；`more` 表示这一天还有更早的。
- 日志每行的内容见运行时设计第 10 部分「事件日志」：`type` 是 `event`（事件，带 `routes` 和 `deliveries`）、`duplicate`（重复推送）、`invalid`（格式不对）、`connected`、`disconnected`、`failed`、`warning`（来源的警告，`text` 是内容）。

路由不能通过接口修改，改路由文件的是成员（要审批）或用户自己。

## 浏览器

| 接口 | 说明 |
|---|---|
| `GET /v1/browser-blocklist` | 成员的浏览器禁止访问的网址：`{ "runtime": "127.0.0.1:6001", "hosts": ["example.com", "localhost:8888"] }`。`runtime` 是运行时网页端的地址，总是禁止，不在 `hosts` 里 |
| `PUT /v1/browser-blocklist` | `{ "hosts": [...] }` 整个替换。每项是主机名或 IP，可以带端口，也可以是整个网址（只取主机名和端口）；统一成小写，去掉重复。有一项不对时报错，什么都不改。返回和 GET 一样 |

## 本机文件

网页端预览运行时所在机器上的文件用。`path` 都要完整路径，相对路径报错。Windows 的网络路径（`\\server\share`）也报错：一读就连到那台机器、交出当前用户的登录凭据，而链接可能是模型照着网页写的。

| 接口 | 说明 |
|---|---|
| `GET /v1/files?path=<完整路径>` | 文件的信息：`{ "path": "...", "name": "report.md", "kind": "file", "size": 1234, "modifiedAt": 1730000000000, "mime": "text/markdown" }`。`kind` 是 `file` 或 `directory`（文件夹没有 `size`、`mime`）；`mime` 按扩展名定，认不出的看开头：是文字时 `text/plain`，否则 `application/octet-stream`。不存在、没有权限时报错 |
| `GET /v1/files/content?path=<完整路径>` | 文件内容，支持 `Range`（视频、音频拖进度，大文本只取开头）；带 `download=1` 时作为附件下载 |

- 能读运行时这个系统用户能读的文件：令牌等于这个用户的完整权限，单独限制这个接口没有意义。
- 运行时的令牌和密钥、成员浏览器的数据、数据库（运行时设计「保护运行时的数据」里的敏感文件）不返回（403）：不是给人看的，也免得一点开就把令牌显示在屏幕上。
- 内容不能在网页端的源里当网页执行：都带 `X-Content-Type-Options: nosniff`；HTML、XML（里面可以写 XHTML 的脚本）按 `text/plain` 返回（网页端拿文字放进沙箱显示）；SVG 带 `Content-Security-Policy: sandbox`，在 `<img>` 里照常显示，直接打开时脚本拿不到网页端的登录状态。消息和直接说话的附件、资源文件、头像也一样：它们可能是成员写的文件。
- Cookie 是 SameSite=Strict，别的网站引用这个地址时不带 Cookie，读不到；成员的浏览器带标记头，一律拒绝（见「约定」）。

## Git 仓库

网页端工作台的 Git 标签用，只读：看分支、改动、提交历史和 diff，不暂存、不提交、不切分支、不获取远程。要动手时在终端里自己用 git。`path` 的要求和「本机文件」一样：完整路径，不接受网络路径。

| 接口 | 说明 |
|---|---|
| `GET /v1/git/repository?path=<完整路径>` | 这个目录在不在 Git 仓库里：`{ "available": true, "repository": { "root": "E:/work/app", "branch": "main" } }`。不在仓库里时 `repository` 是 `null`；找不到 git 时 `available` 是 `false`。目录卡片用，只跑一条很快的命令 |
| `GET /v1/git/status?path=<仓库根目录>` | 分支和改动，见下 |
| `GET /v1/git/log?path=<仓库根目录>&before=<提交>&limit=50` | 当前分支的提交历史，从新到旧：`{ "commits": [...] }`。只沿第一个父提交走（合并进来的分支上的提交不列，合并提交本身列），是一条线，翻页不漏不重。`before` 是上一页最后一个提交的哈希，取它之前的；`limit` 最多 200。每个提交：`{ "hash", "parents": [], "author", "email", "authoredAt", "subject" }`，`authoredAt` 是毫秒。空仓库时是空列表 |
| `GET /v1/git/commits/:hash?path=<仓库根目录>` | 一个提交：完整的提交说明（`message`）和改了哪些文件（`files`，写法同下面的改动） |
| `GET /v1/git/diff?path=<仓库根目录>&file=<相对路径>&area=<哪里>` | 一个文件的 diff。`area` 是 `staged`（已暂存，和 HEAD 比）、`unstaged`（工作区和暂存区比）、`untracked`（整个文件都是新增，运行时直接读文件）、`commit`（要再带 `commit=<哈希>`，和它的第一个父提交比，第一个提交和空的比）。改名、复制的文件再带 `oldPath=<原来的相对路径>`，两个一起比才看得出是改名。`file`、`oldPath` 不能是完整路径，也不能跑出仓库。返回 `{ "diff": "统一 diff 的文字", "binary": false, "truncated": false }`。运行时的令牌、密钥这些敏感文件和「本机文件」一样不给看（403） |

`status` 返回：

- `branch`：当前分支名；不在任何分支上时是 `null`，`head` 写当前提交（`{ "hash", "subject" }`，空仓库时是 `null`）。
- `upstream`：跟踪的远程分支，`{ "name": "origin/main", "ahead": 2, "behind": 0 }`；没有时是 `null`。领先、落后是和上次获取远程时比的，运行时不获取（获取会改本地记的远程分支，算写操作）。
- `fetchedAt`：上次获取远程的时间（`FETCH_HEAD` 的修改时间，毫秒），没获取过是 `null`。
- `state`：仓库正在 `merging`、`rebasing`、`cherry-picking`、`reverting`、`bisecting`，没有时是 `null`。
- `changes`：`conflicted`（有冲突）、`staged`、`unstaged`、`untracked` 四组，按路径排。每个文件 `{ "path", "oldPath", "status", "added", "removed", "binary" }`：`status` 是 `added`、`modified`、`deleted`、`renamed`、`copied`、`typeChanged`；`oldPath` 只有改名、复制时有；未跟踪的文件没有行数。一个文件可以同时在已暂存和未暂存里。
- 改动太多时每组最多 1000 个，`truncated` 为 true。

怎么跑 git：

- 用命令行的 git（2.31 以上），参数逐个传，不经过 shell。找 git：PATH 里的 `git`；Windows 上还看 Git for Windows 的安装目录和运行时装的 PortableGit（`cmd/git.exe`），和找 Git Bash 的地方一样；其他系统还看 `/usr/bin`、`/usr/local/bin`、`/opt/homebrew/bin`。去掉 `GIT_DIR` 这类环境变量，不然 git 会去看别的仓库。
- 不碰锁：带 `--no-optional-locks`。`git status` 平常会顺手刷新索引、短暂锁住仓库，成员这时在用 git 就会报「另一个 git 进程在运行」。
- 不执行仓库里配置的程序：这些命令在沙箱外、以使用者的身份运行，成员在沙箱里能改仓库的配置，不关掉的话打开面板就会执行它写进去的程序。所以带 `-c core.fsmonitor=false`；diff 带 `--no-ext-diff --no-textconv`；仓库里配的过滤器（`filter.<名字>.clean`、`smudge`、`process`）先读出名字，再用 `GIT_CONFIG_COUNT` 全部换成空的，`required` 也关掉；`-c log.showSignature=false` 不验签名（会执行配置的 gpg 程序）；子模块带 `--ignore-submodules=dirty`，不进子模块看工作区。
- 不连网：`-c protocol.allow=never`，`GIT_NO_LAZY_FETCH=1`（部分克隆的仓库缺对象时不去远程取）。
- 不等输入：`GIT_TERMINAL_PROMPT=0`。路径按原样输出：`-c core.quotepath=false`，列表用 `-z` 分隔；给的路径按字面匹配（`GIT_LITERAL_PATHSPECS=1`），文件名里的 `*` 不当通配符。
- 每条命令最多 15 秒，超时报错，连同它启动的进程一起结束；diff 最多 5000 行或 1 MB，超出的截掉，`truncated` 为 true。同时跑的几条命令都结束了才返回，有一条出错也等其他的结束，不留在后面占着仓库。
- git 自己报的错（如「detected dubious ownership」）原样返回，网页端照着显示，代码是 `git_error`（400）；超时是 `git_timeout`，输出大得异常是 `git_output_too_large`，找不到 git 是 `git_unavailable`。仓库的文件夹不在了时是 404。

## 终端、PortableGit 和沙箱

| 接口 | 说明 |
|---|---|
| `GET /v1/terminals` | 全部终端 |
| `POST /v1/terminals` | `{ "cwd": "...", "createDirectory": true }` 新建，`cwd` 不填时用用户目录。前端建的终端一开始由用户操作。上限只算 shell 还在跑的终端（退出了就不占名额）：每位成员自己的（`maxTerminals`，默认 3）、AI 成员合计（默认 16，见 `GET /v1/terminals/limits`）、用户自己建的 20 个，用户建的不进 AI 的额度。超了返回 `invalid_argument`。`cwd` 不存在、但上级目录存在时：没带 `createDirectory` 报错，代码是 `directory_missing`，网页端据此请用户确认；带了就先建这一级文件夹。只建最后一级，上级目录也不存在时照常报错。AI 建终端不会自动建文件夹 |
| `GET /v1/terminals/limits` | 终端数量的全局上限：`{ "limits": { "maxAiTerminals": 16, "problem": null } }`。`problem` 是数据目录的 `terminals.json` 写错时的原因，这时按默认值 16 处理 |
| `PUT /v1/terminals/limits` | `{ "maxAiTerminals": 8 }`，1 到 32，改完立即生效，落盘到 `terminals.json` |
| `GET /v1/terminals/:terminalId/screen` | 屏幕快照；之后的输出由事件流的 `terminal.output` 推送。运行时在 Windows 上时带 `windowsPty`（`backend`、`buildNumber`），前端的 xterm.js 照着设置；其他系统是 `null`。终端查询由运行时回复，前端的 xterm.js 不要回复 |
| `POST /v1/terminals/:terminalId/input` | `{ "data": "..." }` 输入 |
| `POST /v1/terminals/:terminalId/resize` | `{ "cols": 100, "rows": 30 }`。只用于前端建的终端；AI 成员建的终端尺寸固定，改大小报错 |
| `POST /v1/terminals/:terminalId/takeover` | 用户接管成员的终端，这时成员只能读不能输入 |
| `POST /v1/terminals/:terminalId/release` | 交给 AI 成员：唤醒在等这个终端的成员；没人在等时给建它的成员记一条不唤醒的，见运行时设计「终端的接管」 |
| `POST /v1/terminals/:terminalId/decline` | `{ "memberId": "M_..." }` 用户不用接管：撤掉这个成员请你接管的请求，给它记一条 `declined` 让它继续；同一个终端上其他成员的请求不动。终端已经关掉时照常返回，没有这条请求时原样返回 |
| `POST /v1/terminals/:terminalId/close` | 关闭。已退出的终端不会自动清除，留到关闭为止 |
| `GET /v1/portable-git` | PortableGit 的安装状态，以及当前用的 shell |
| `POST /v1/portable-git/install` | 开始下载安装，进度由 `portableGit.progress` 推送 |
| `POST /v1/portable-git/cancel` | 取消安装 |
| `GET /v1/remote` | 公网访问：`{ "enabled": false, "hostname": null, "hostnames": [], "tokenTail": null, "cloudflaredPath": null, "cloudflared": { "kind": "missing" }, "process": { "kind": "off", "error": null }, "origin": "http://127.0.0.1:6001", "lastOrigin": null }`。`cloudflared.kind` 是 `missing`、`downloading`（带 `receivedBytes`、`totalBytes`）、`ready`（带 `version`、`path`）、`unsupported`、`failed`（后两个带 `reason`）；`process.kind` 是 `off`、`starting`、`connected`、`error`（带 `error`）；不带 cloudflared 的输出，配的时候有问题去看数据目录的 `cloudflared.log`；`origin` 是在 Cloudflare 后台 Public Hostname 里要填的服务地址；`lastOrigin` 是上次真连上时用的那个，和 `origin` 不同时说明端口或域名改过；`hostnames` 是隧道之外还接受的域名（Tailscale serve 的 ts.net 域名之类），和隧道开关无关。带令牌的链接不在这里，见下面的 `POST /v1/remote/link` |
| `PUT /v1/remote` | `{ "hostname": "reman.example.com" }`、`{ "hostnames": ["reman.tail1234.ts.net"] }`、`{ "token": "..." }`、`{ "cloudflaredPath": "..." }`、`{ "enabled": true }`，只改给出的那几项。`hostname` 只收域名（小写字母、数字、横杠、点，不能是 localhost 或 IP），`null` 清空；`token` 加密保存，不回显；`cloudflaredPath` 是已有的 cloudflared 的绝对路径，`null` 清空。打开开关前主机名和 token 都要有；域名格式不对时报错，什么都不改。`hostnames` 收数组，也收逗号或空格分开的一串，每个都是域名（不收 IP、localhost），去重；空数组清空。网页端只填一个（Tailscale 那个域名），写多个是给接口用的。返回和 GET 一样 |
| `POST /v1/remote/install` | 下载 cloudflared：固定版本，下载后核对大小和 SHA-256；进度看 `remote.changed` 事件后重新 GET |
| `POST /v1/remote/link` | `{ "url": "https://reman.example.com/#token=..." }`：手机上打开一次的带令牌链接。不带令牌的状态里没有它，用户点了「复制链接」或「显示二维码」时才要。带 `{ "host": "reman.tail1234.ts.net" }` 时给 `hostnames` 里那个域名的链接，域名不在名单里时报错 |
| `GET /v1/sandbox` | 沙箱：`{ "enabled": true, "state": { "kind": "ready" }, "installed": true, "problems": [{ "directory": "...", "reason": "..." }] }`。`state.kind` 是 `off`、`checking`、`installing`（`granting` 为 true 时用户已在系统窗口里允许，正在授权读用户目录）、`uninstalling`、`notInstalled`、`ready`、`unsupported`、`failed`（后两个带 `reason`）；`installed` 是 Windows 上装好了；`problems` 是沙箱能用时放不进沙箱的工作目录；`network` 是沙箱里的命令能连哪些地址：`{ "mode": "allow", "hosts": ["github.com"] }`，`mode` 是 `none`、`all`、`allow`、`deny`；`networkProblem` 是 `sandbox.json` 里的网络设置写错的原因，这时照不允许处理，没有错时是 null |
| `PUT /v1/sandbox` | `{ "enabled": true }` 打开或关上。打开时 Windows 上没装过就开始安装；正在安装或卸载时报错。`{ "network": ... }` 整个替换网络设置：`"all"`、`"none"`、`{ "allow": [...] }` 或 `{ "deny": [...] }`，每项是主机名或 IP，可以带端口，也可以是整个网址（只取主机名和端口）；统一成小写，去掉重复；有一项不对或是本机地址时报错，什么都不改。返回和 GET 一样 |
| `POST /v1/sandbox/install` | Windows 上开始安装，会弹系统的确认窗口 |
| `POST /v1/sandbox/uninstall` | Windows 上开始卸载，会弹系统的确认窗口；卸载后开关是关 |

## 事件流

`GET /v1/events` 是 SSE。每条事件的 `event` 是类型，`data` 是 JSON。事件只说明「什么变了」，前端需要细节时再查询。

- 有编号的事件带 `id: <epoch>:<revision>`。断线重连时用 `Last-Event-ID` 或 `?after=<epoch>:<revision>` 说明收到了哪里，运行时补发之后的事件；两个都有时认 `Last-Event-ID`：浏览器自己重连时地址不变，`after` 还是上次打开时的位置。运行时重启过（`epoch` 变了）或者补不回来时，先发一条 `resync`，前端应重新拉取状态。
- 连上就发出响应头；每 15 秒发一次心跳注释。
- 一条连接积压的、还没发出去的数据超过 8 MB 时，运行时断开它；客户端照常重连，按上面补发或收到 `resync`。

有编号的事件：

| 类型 | 说明 |
|---|---|
| `member.changed` | 成员变了，包括它的记忆变了（`memberId`） |
| `memberFolders.changed` | 成员文件夹的读取结果变了 |
| `skills.changed` | 技能目录里的文件变了，或者新成员的默认技能变了 |
| `customTools.changed` | 自定义工具目录里的文件或 `custom-tools.json` 的配置变了 |
| `mcp.changed` | MCP 服务器的状态或工具变了 |
| `external.changed` | 事件日志新写了一行，或者路由目录里的文件变了 |
| `models.changed` | 模型配置变了 |
| `toolDefaults.changed` | 新成员的工具默认设置变了 |
| `browserBlocklist.changed` | 成员浏览器禁止访问的网址变了 |
| `tools.changed` | 成员的工具设置变了（`memberId`） |
| `group.changed` | 群聊变了（`groupId`） |
| `memberSections.changed` | 成员页的分组变了 |
| `timeline.viewed` | 使用者看到的位置变了（`memberId`） |
| `plan.changed` | 成员更新了计划，或者用户清空了计划（`memberId`） |
| `message.created` | 新消息（`messageId`、`conversation`、相关成员 `memberIds`） |
| `conversation.read` | 成员读了对话（`memberId`、`conversation`） |
| `timeline.appended`、`timeline.updated` | 时间线新增或更新了条目（`memberId`、`itemIds`） |
| `run.changed` | 运行开始或结束（`memberId`、`runId`） |
| `work.changed` | 成员的工作状态变了：`state` 在 `running`、`optimizing`、`waiting_tasks`、`pending`、`quiescent` 之间切换，或者 `stopReason` 变了（`version` 加一）；带 `memberId` 和完整快照 `work`（同 `GET /v1/members/:memberId/work` 的返回）。`phase`、后台任务个数这些变化不发 |
| `scheduledRetry.changed` | 成员的定时重试创建、改期、取消或到期消费（`memberId`），重新查询 `GET /v1/member-states` |
| `compactionCooldown.changed` | 成员整理冷却开始、延长、解除或到期（`memberId`），重新查询 `GET /v1/member-states` |
| `idleCompaction.changed` | 缓存过期前整理的机会用掉了，或空闲整理结束了（`memberId`）；状态用 `GET /v1/members/:memberId/idle-compaction` 查 |
| `modelRequestDebug.changed` | 当前实例切换记录模式、保存或跳过一次记录，重新查询 `GET /v1/model-request-debug`。事件不含正文或路径。 |
| `notificationSettings.changed` | 当前实例通知设置已保存，重新查询 `GET /v1/notification-settings` |
| `unattended.changed` | 当前实例的无人值守模式已切换，重新查询 `GET /v1/unattended` |
| `approval.changed` | 审批请求新增或处理了（`memberId`、`approvalId`） |
| `task.changed` | 后台任务变了（`memberId`、`taskId`） |
| `codeCall.changed` | `run_tool_script` 的脚本里的一次调用变了（`memberId`、`runId`、`callId`、`callIndex`） |
| `reminder.changed` | 定时新建、修改、取消或触发了（`memberId`） |
| `terminal.changed` | 终端变了（`terminalId`） |
| `portableGit.changed` | PortableGit 的安装状态变了 |
| `sandbox.changed` | 沙箱的开关、状态或放不进沙箱的工作目录变了；`shell` 工具的说明、参数和审批方式的写法跟着变 |

没有编号、只推给当前连着的前端、不补发的增量。其中 `member.activity` 和 `run.delta` 在连上时（包括重连）先补一次现在的样子：每个正在运行的成员一条 `member.activity`，正在流式输出的那次请求每种一条 `run.delta`，`delta` 是这次尝试到目前为止的全部内容。前端重连时先清掉已有的流式内容，再按收到的接上，断线期间的输出就不会缺一截。之后照常推增量。

| 类型 | 说明 |
|---|---|
| `run.delta` | 模型流式输出的增量（`memberId`、`runId`、`requestId`、`attempt`、`kind` 是 `text` 或 `reasoning`、`delta`）。`attempt` 是这次请求的第几次尝试，从 1 开始：自动重试时模型从头输出，`attempt` 变了就从头接。这次请求的输出进入时间线后，时间线条目的 `requestId` 和它相同。压缩请求只推 `reasoning`，压缩结束后它在压缩记录的 `requests` 里，`requestId` 相同 |
| `member.activity` | 正在运行的成员换了一步、工具等待沙箱的状态变化，或者请求模型时开始输出另一项、一次请求完成时更新这次运行的统计（`memberId`、`activity`，运行结束时是 `null`） |
| `terminal.output` | 终端的原始输出（`terminalId`、`seq`、`data`）。前端拿屏幕快照后，丢掉序号不大于快照的增量 |
| `call.output` | 执行中的 `shell` 调用有新输出（`memberId`、`runId`、`callId`），每个调用每秒最多一次。只说有新输出，不带内容，要看时用 `GET /v1/runs/:runId/calls/:callId/output` 取。做成增量不占编号：长命令一直在输出，占编号会很快挤掉补发用的缓冲 |
| `portableGit.progress` | PortableGit 的下载进度（`receivedBytes`、`totalBytes`） |

## 通知流

`GET /v1/notifications/stream` 是桌面壳和浏览器共用的 SSE 流，只推运行时生成的成品通知，和 `/v1/events` 的补发/重连互不影响。每条通知带 `id`（运行时内自增）、`kind`（`approval`、`takeover`、`message`、`failure`、`member_stop`）、`title`、`body`、`tag`；点击后要打开的站内路径放在 `path`（可没有），另带 `openOverview: true`（审批通知，打开概况栏）或 `openTerminalId`（接管终端通知，打开工作台里的终端）。通知按 `notifications.json` 里的设置生成，规则和网页端通知一致（第一次看到的待处理状态和出错状态不补发，关闭开关时仍记基线）。最多缓存最近 64 条用于重连补发。

可选字段 `showInForeground: true` 表示即使浏览器页面或桌面端当前实例在前台也提醒。只有用户为成员开启的「停止后提醒」使用该策略：运行和后台任务结束后，确认已空闲、因出错停止或运行中断时发送；主动暂停不提醒。开启「成员出错」时，同一次失败合并成一条带该字段的 `failure`；关闭时仍通过 `member_stop` 提醒。普通通知不带该字段，沿用前台静默规则。该字段不改变权限、去重或点击行为。

SSE 事件的 `id` 是 `<epoch>:<notification.id>`，`epoch` 和 `/v1/state` 里的 `events.epoch` 一致。重连时 `Last-Event-ID` 优先于 URL 的 `after`：

- 同 epoch 的 `<epoch>:<id>`：补发 `id` 大于它的最近通知；
- `after=latest` 或 epoch 不一致：不补历史，只推当前之后的新通知；
- 旧数字 `after=<id>` 按当前 epoch 的 id 兼容。

连接可以带 `client=desktop` 或 `client=browser`（默认按 `browser` 算）。服务端记录通知流连接，发不带 `id` 行的 `event: presence`，数据 `{ desktop: 数量 }`：连接建立时发一次，有桌面壳连接连上或断开时再广播；浏览器用它判断本机是否已有桌面壳负责弹原生通知。

桌面壳收到后用 Windows toast 显示，点击由 `reman://notification` 协议交回已运行的单实例，切到该实例并打开 `path`/`openOverview`/`openTerminalId`；已运行的桌面壳收到点击而目标实例已停止时弹提示，不切换（应用未运行时只冷启动默认实例）。桌面壳按实例记住 `(pid, last_id)` 游标：首次连接或运行时 PID 变化从 `after=0` 开始（补发本进程最近通知），同一 PID 断线重连用 `after=<last_id>`；PID 变化或实例停止时清掉旧游标。

浏览器端同一来源同一时间只有一个 leader 标签消费通知流并弹系统通知（`BroadcastChannel` + Web Locks 协调，leader 是最近聚焦的标签）；新打开或刷新且没有其他标签时用 `after=latest`，不补弹旧通知；leader 交接时用广播的 `<epoch>:<id>` 游标续接。浏览器必须获准通知，普通通知仅在页面不在前台时弹；本机回环地址且 `presence.desktop > 0` 时不弹（由桌面壳负责），经隧道打开的远程页面不受此限制。
