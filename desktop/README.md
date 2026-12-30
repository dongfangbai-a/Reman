# Reman Windows 桌面壳

这是 Reman 的 Windows x64 桌面版外壳，基于 Tauri v2 和系统 WebView2。运行时随安装包一起发布；构建时会把运行时源码打成一个 `src/main.bundle.mjs` 入口，`node_modules` 里的原生和可选依赖仍外部加载，以减少启动时要加载的模块。

## 目录

- `src-tauri/`：Tauri/Rust 外壳，负责启动内置运行时、单实例、托盘和窗口。
- `ui/`：壳自己的启动页，只在运行时页面加载完成前隐藏使用，正常启动不会显示。
- `scripts/bundle-runtime.mjs`：把运行时源码打成一个入口，减少启动模块数量。
- `scripts/stage-runtime.mjs`：把运行时源码、打包入口、`web/dist`、生产依赖、`node.exe` 和命令行启动器 `cli/reman.exe` 组装到 `src-tauri/runtime/`。
- `src-tauri/runtime/`：组装结果，构建时作为资源打进安装包，不提交。

## 开发构建

需要 Windows x64、Node.js 24、Rust stable MSVC 工具链和 WebView2。

```bash
npm run web:build
npm --prefix desktop install
npm --prefix desktop run stage
```

只编译壳：

```bash
cd desktop
node ../scripts/sync-version.mjs
npx tauri build --no-bundle
```

## 版本号

根目录 `version.json` 的 `version` 是产品版本唯一来源，决定安装包、更新器和「关于」显示的版本。发新版本时只改这一处；`desktop:dev` 和 `desktop:build` 会先把它写入 `desktop/src-tauri/tauri.conf.json`。

`web/`、`desktop/` 的 package 版本和 `Cargo.toml` 的版本是各自模块的版本，和产品版本无关，只有该模块自己需要时才升。

```bash
npm run version:sync   # 把 version.json 写入 tauri.conf.json
npm run version:check  # 只检查；CI 使用
```

本地调试构建（正式发布由 CI 完成，见下面「发布」）：

```bash
cd desktop
$env:TAURI_SIGNING_PRIVATE_KEY = "C:\path\to\tauri-updater.key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "密码"
npx tauri build
```

更新包签名私钥不要提交到仓库，发布时由发布者保管。`tauri.conf.json` 里的 `plugins.updater.pubkey` 是公钥，可以公开。

## 发布

正式发布不在本地构建。`.github/workflows/release.yml` 在推送 `v*` tag 或手动触发时构建 Windows 安装包，生成签名和 `latest.json`，然后创建 GitHub Release。

发布步骤：

1. 确认根目录 `version.json` 的版本，例如 `0.1.2`
2. 把对应代码合并到 `main`
3. 在 `main` 的对应提交上打 tag，例如 `v0.1.2`
4. 推送 tag；也可以手动触发 workflow，填入已存在的 tag

CI 需要仓库的 Actions secrets：

- `TAURI_SIGNING_PRIVATE_KEY`：更新签名私钥的完整内容
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：私钥密码

workflow 会校验 tag 与 `version.json` 一致，并在 Release 中上传安装包、`.sig` 和 `latest.json`。平时合并 PR 不触发发布，也不需要更新签名私钥。

更新说明默认从上一个发布 tag 以来合并的 PR 里汇总：取每个 PR 正文中「## 更新说明」一节（模板见 `.github/pull_request_template.md`），同时写进 `latest.json` 的 `notes` 和 Release 正文，桌面端的更新弹窗里看到的就是它。手动触发时填的 `notes` 优先；首个版本或没有可用的说明时退回「Reman <version>」。

## 安装和运行

- 安装目录：`%LOCALAPPDATA%\Programs\Reman`
- 数据目录：`%LOCALAPPDATA%\Reman`，与直接运行运行时一致。
- 关闭窗口不退出，程序留在托盘；托盘菜单可打开窗口、在浏览器中打开当前实例、切换到其他正在运行的实例和退出：在浏览器中打开会把同一个地址 `http://127.0.0.1:{端口}/#token=…` 交给系统默认浏览器，令牌可复用，浏览器里的页面和桌面壳里的页面可以同时连同一个运行时。日志目录和数据目录在帮助菜单里，打开的是当前实例的目录。非当前实例可以在实例管理页停止后再启动；当前实例不能停止，要重启就退出后重新打开。
- 桌面壳用实例的固定端口或传 `--port 0` 自动选端口。无论固定还是自动，成功监听后都会把实际端口记到该实例的 `desktop-port`；自动模式下次优先尝试它，被占用才换新端口。网页端的本地存储（主题、草稿等）按源（含端口）分开存。桌面壳从该实例的 `runtime.json` 读取当前端口和 token，正常退出时该文件会删除。
- 日志在各自数据目录的 `logs/desktop.log`。

## 不打开桌面端启动运行时

Windows 安装包提供独立的 `reman` 命令。首次安装时默认勾选「将 reman 命令加入当前用户的 PATH」，重装和升级时沿用上次的选择。安装后在新终端中运行 `reman` 或 `reman --help` 查看用法。

在 PowerShell 中初始化并启动一个新实例：

```powershell
reman init --data-dir "F:\RemanData\example"   # 仅初始化，目录须不存在或为空
reman start --data-dir "F:\RemanData\example"  # 打印访问链接，按 Ctrl+C 停止
```

也可以直接在已有实例的数据目录中启动：

```powershell
Set-Location "F:\RemanData\example"
reman start --port 6200
```

未勾选 PATH 时，可通过完整路径调用，例如 `& "$env:LOCALAPPDATA\Programs\Reman\runtime\cli\reman.exe" --help`。部分安装布局位于 `resources\runtime\cli`。仅 `cli` 目录加入 PATH，内置的 `node.exe` 不会影响终端中的 Node.js 版本。

- 未指定 `--data-dir` 时使用当前目录。`reman start` 只打开带 Reman 数据库标记的实例，不会自动建库或补标记。无标记的旧实例请按原方式启动。
- `--port <非零端口>` 严格使用指定值，端口占用时退出，不改上次记录。省略端口或传 `--port 0` 时优先使用此实例的 `desktop-port`；没有有效记录或端口已被占用时，交给系统分配。成功启动后更新记录，不修改桌面端的固定端口配置。
- 同一个目录不能同时启动两个运行时。`reman start` 启动的是独立进程，不由桌面壳启动或停止；更新或卸载该安装前，先在启动它的终端按 Ctrl+C 停止这些实例。

## 多运行时实例

- 默认运行时固定使用 `%LOCALAPPDATA%\Reman`，桌面壳启动时只启动它。
- 标题栏的「运行时」标签打开实例管理页（再点一次关闭并回到原页面）：可以新增、编辑、删除实例，启动、启动并切换、切换到桌面端、浏览器打开、停止；数据目录可以用系统文件夹选择框选。
- 每个自定义实例有自己的数据目录和可选固定端口（留空表示自动，沿用该数据目录的 `desktop-port`）。配置保存在 `%LOCALAPPDATA%\Reman\desktop\runtimes.json`；删除实例只移除配置，不删数据目录。
- 同时最多运行 5 个实例（含默认运行时）。托盘右键只列出其他正在运行的实例，点击切换；桌面端是单窗口，切换时窗口导航到目标运行时，其他实例继续在后台运行。
- 会话 Cookie 名带端口（`reman_token_<端口>`，旧的无端口 `reman_token` 仍兼容），同一浏览器可以同时打开多个不同端口的运行时，互不覆盖。
- 当前正在使用的实例不能停止或删除，默认实例不能编辑或删除；运行中的实例进程意外退出时会被标成启动失败。
- 桌面壳为每个正在运行的实例保持一条通知流订阅（`/v1/notifications/stream?client=desktop`），用 Windows 原生 toast 弹出：当前实例窗口有焦点时只弹单独订阅的「停止后提醒」，窗口失焦/最小化/缩到托盘时弹，其他后台实例始终弹；标题带实例名前缀。订阅按实例保存 `(pid, last_id)` 游标：首次启动/PID 变化从 `after=0` 开始补发本进程最近通知，同 PID 重连用 `after=<last_id>`。toast 通过 `activationType="protocol"` 指向 `reman://notification`，安装器注册 `reman` 协议；点通知（包括收进操作中心后再点）会经单实例插件把目标交给已运行的桌面壳，把窗口带到前面、切到对应实例并打开目标页面（审批展开概况栏，接管终端打开工作台终端）。运行时已停止时弹提示，不切换。
- 通知设置（待处理、成员出错、真人消息、要提醒的真人和停止后提醒）存在各自数据目录的 `notifications.json`，网页端设置页和桌面壳共用；旧版本存在浏览器 localStorage 里的偏好会在网页端第一次读设置时迁移过去。桌面壳里网页端不连通知流、不弹浏览器通知；浏览器里也消费同一条通知流，同一来源只有一个 leader 标签（最近聚焦的标签，BroadcastChannel + Web Locks 协调）连流和弹通知，多标签不会重复。本机浏览器在 `presence.desktop > 0` 时让桌面壳弹原生通知，经隧道打开的远程页面仍由浏览器自己弹。

开发时可以用环境变量隔离：

- `REMAN_DESKTOP_DATA_DIR`：桌面壳使用的数据目录。
- `REMAN_DESKTOP_RUNTIME_DIR`：运行时目录，默认是安装资源目录下的 `runtime/`。

## 安装界面

NSIS 安装器用 `windows/installer.nsi`（Tauri 默认模板的副本）和 `bundle.windows.nsis` 配置定制：

- 安装器注册 `reman://` 协议（`Software\Classes\reman`），用于桌面通知点击后切回对应实例；卸载时删除。
- 界面语言简体中文（`languages: ["SimpChinese"]`，不弹语言选择）；左下角显示 `bundle.copyright` 的「© 2026 东方白」。
- 欢迎页和完成页的侧栏图 `windows/sidebar.bmp`（492×942，逻辑尺寸 164×314 的 3 倍）、内页页眉图 `windows/header.bmp`（450×171，150×57 的 3 倍），白底 + logo + Reman，底部蓝色细条；安装器按 DPI 把图缩到控件大小，给高分辨率图才不会糊，换 logo 时要重新出图。
- 安装器和卸载器图标用 `icons/icon.ico`。
- 保留选择安装目录页，默认 `%LOCALAPPDATA%\Programs\Reman`（升级时沿用上次的安装位置）；页面流程是 欢迎 → 安装目录 → 命令行工具（可选将 `reman` 加入 PATH）→ 安装 → 完成，有旧版本时多一页重装/卸载选择。自动更新的 passive 模式不走这些页面，不受影响。

## 文件拖放

建窗口时用 `.disable_drag_drop_handler()` 关掉了 Tauri 的拖放处理器。开着它时，Tauri 会把 WebView2 的拖放目标换成自己的（并把 `AllowExternalDrop` 设成 `false`），页面收不到 HTML5 的 `dragenter` / `dragover` / `drop`：拖文件进输入框、拖成员分组、拖工作台标签都会没有反应。

不要换成窗口的 `.drag_and_drop(false)`：那关的是窗口级拖拽，会连标题栏拖动一起关掉（标题栏靠 `data-tauri-drag-region` 拖动）。

关掉后 WebView2 自己接收外部拖放（`AllowExternalDrop` 回到默认的允许），文件或链接落在输入框以外可能触发浏览器的默认动作（打开文件、跳到那个地址）。这一点按 Edge 的行为推断，没有在桌面壳里复现过；不管会不会发生，网页端 `web/src/desktop/fileDrop.ts` 都把它挡住（只在桌面壳里启用）：带文件或链接的 `dragover` / `drop` 在 window 的捕获阶段 `preventDefault()`。页面内部的拖拽只带 `text/plain`，不受影响。真正加附件的是输入框区域自己的 `useFileDrop`。

需要 WebView2 运行时 101.0.1210.39 以上，更老的版本上这个开关不起作用。

## 网页链接

网页端 `Markdown` 里的网址链接是 `<a target="_blank">`，在浏览器里是新标签页；在 WebView2 里 `target="_blank"` 和 `window.open` 都是 `NewWindowRequested`。Tauri 的 `OnNewWindow` 默认是 `Deny`，wry 没拿到处理函数就直接 `SetHandled(true)` 吞掉，所以在桌面壳里点链接没有任何反应。

建窗口时用 `.on_new_window(...)` 接管：只把 `http`、`https` 链接交给系统默认浏览器打开（`ShellExecuteW` 的 `open`，其他协议不开），然后返回 `NewWindowResponse::Deny`，壳里不另开窗口。

## 系统通知

桌面壳通知由 Rust 侧直接生成 Windows toast XML 并用 `ToastNotificationManager` 显示，AppUserModelID 用应用标识 `work.mingyue.reman`，不再依赖 `tauri-plugin-notification`。toast 的 `activationType="protocol"` 指向 `reman://notification?runtime=<实例>&path=<站内路径>&overview=1&terminal=<终端>`：安装器在 `Software\Classes\reman` 注册协议（卸载时删除），点击 toast 或操作中心里的通知都会启动带 URI 的进程，单实例插件把 URI 交给已运行的桌面壳，再执行切换实例、打开目标页面。冷启动时只会起默认运行时，若目标是默认实例就直接打开目标页，其他实例未运行时记录日志并打开默认页。已运行的桌面壳收到单实例转发、但目标运行时已停止时弹提示框说明无法打开。

为成员单独开启的「停止后提醒」携带 `showInForeground: true`，桌面端和浏览器在前台也会弹出。同一次失败和「成员出错」合并时保留这一标记，只发一条。未携带标记时使用普通通知规则。

普通通知在当前实例主窗口有焦点时不弹，其他后台实例、窗口失焦/最小化/缩到托盘时都弹；`CloseRequested` 隐藏到托盘时也会把焦点标记清掉。网页端在桌面壳里不创建通知流、不弹通知，设置页桌面分支跳过浏览器权限检查；`on_permission_request` 仍只对通知返回 Allow，供 WebView2 页面使用。浏览器里也消费 `/v1/notifications/stream?client=browser`：同一来源只有一个 leader 标签连流和弹通知（BroadcastChannel + Web Locks 选最近聚焦的标签，游标 `<epoch>:<id>` 交接），必须获准通知，普通通知仅在页面不在前台时弹，回环地址在 `presence.desktop > 0` 时让桌面壳弹；没有 BroadcastChannel / Web Locks 的旧浏览器退回每标签独立。

WebView2 里 `document.visibilityState` 一直是 `visible`（切到别的应用、最小化都不变），浏览器里的「页面不在前台」用 `document.visibilityState + document.hasFocus()`；桌面壳的焦点跟踪在 `web/src/desktop/foreground.ts`。

## 自动更新

更新清单地址为 GitHub Release 的 `latest.json`：

```text
https://github.com/dongfangbai-a/Reman/releases/latest/download/latest.json
```

安装包构建会生成 NSIS 安装器（同时作为更新包）和同名 `.sig`；发布时把安装器、`.sig` 和 `latest.json` 一起上传到 release。生成更新清单：

```bash
npm --prefix desktop run latest-json -- --notes "第一版"
```

多行的更新说明写进文件，用 `--notes-file` 传（`npm run` 会把多行参数截成第一行，发版 workflow 里是直接 `node desktop/scripts/make-latest-json.mjs --notes-file …` 调的）。

版本默认取根目录 `version.json`；只有要生成别的版本时才加 `--version`。

把安装器、`.sig` 和 `desktop/dist/latest.json` 一起上传到对应 tag 的 GitHub Release。`latest.json` 里的 `signature` 必须来自同一把更新私钥。

第一版可以先发布未签名安装包；Windows Authenticode 代码签名和更新签名是两套机制，不要混淆。

更新检查结果显示在窗口标题栏右侧，帮助菜单可以检查更新、查看更新说明和关于 Reman。桌面端启动时检查一次，之后一直开着时每小时再检查一次（正在下载、已下载待安装或正在检查时跳过；结果没变化时不刷新界面，失败只记日志）；下载完成后需要在确认窗口里点「立即重启并安装」；不会自动下载、安装或重启。

## 文件下载

网页端不自己保存文件：点下载就是 `<a download>`，由 WebView2 下载到系统下载目录，同名文件由 WebView2 自动加后缀（实测连续下载两次同名文件，第二个是「原名 (1)」，不会覆盖）。桌面壳只通过 `on_download` 在开始和结束时各发一个 `desktop-download` 事件，标题栏据此显示「正在下载 X」「X 已保存到下载目录」「下载失败」；下载完成后点一下可以在资源管理器里定位文件，失败时只打开下载文件夹。

标题栏上的下载提示在 8 秒后自动收起，失败的不自动收起；旁边的文件夹按钮任何时候都是打开下载文件夹。

已知取舍：

- 网页端不做下载前的状态探测。服务器返回 404、403 时，WebView2 会把错误响应体当成文件保存下来，事件也是「成功」，所以标题栏会显示「已保存到下载目录」。这时下载目录里的文件内容是错误信息，需要自己核对。
- 网页端的「已下载」只表示点过下载（浏览器不等下载结果），不代表保存成功；保存失败由下载器自己提示，桌面端在标题栏显示。浏览器里没有兜底：失败时网页端照样显示「已下载」，所以图标用中性的下载图标，不用对勾、不用 success 色。
- 同一份文件 1 秒内只启动一次下载，连点两次不会得到两份。
