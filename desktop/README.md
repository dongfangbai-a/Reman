# Reman Windows 桌面壳

这是 Reman 的 Windows x64 桌面版外壳，基于 Tauri v2 和系统 WebView2。运行时随安装包一起发布；构建时会把运行时源码打成一个 `src/main.bundle.mjs` 入口，`node_modules` 里的原生和可选依赖仍外部加载，以减少启动时要加载的模块。

## 目录

- `src-tauri/`：Tauri/Rust 外壳，负责启动内置运行时、单实例、托盘和窗口。
- `ui/`：壳自己的启动页，只在运行时页面加载完成前隐藏使用，正常启动不会显示。
- `scripts/bundle-runtime.mjs`：把运行时源码打成一个入口，减少启动模块数量。
- `scripts/stage-runtime.mjs`：把运行时源码、打包入口、`web/dist`、生产依赖和 `node.exe` 组装到 `src-tauri/runtime/`。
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
npx tauri build --no-bundle
```

生成 NSIS 安装包：

```bash
cd desktop
$env:TAURI_SIGNING_PRIVATE_KEY = "C:\path\to\tauri-updater.key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "密码"
npx tauri build
```

更新包签名私钥不要提交到仓库，发布时由发布者保管。`tauri.conf.json` 里的 `plugins.updater.pubkey` 是公钥，可以公开。

## 安装和运行

- 安装目录：`%LOCALAPPDATA%\Programs\Reman`
- 数据目录：`%LOCALAPPDATA%\Reman`，与直接运行运行时一致。
- 关闭窗口不退出，程序留在托盘；托盘菜单可打开窗口、打开日志目录和退出。要重启运行时，退出 Reman 后重新打开。
- 运行时由桌面壳启动，使用系统分配的空闲端口。实际端口和 token 从数据目录的 `runtime.json` 读取。
- 日志在数据目录的 `logs/desktop.log`。

开发时可以用环境变量隔离：

- `REMAN_DESKTOP_DATA_DIR`：桌面壳使用的数据目录。
- `REMAN_DESKTOP_RUNTIME_DIR`：运行时目录，默认是安装资源目录下的 `runtime/`。

## 自动更新

更新清单地址为 GitHub Release 的 `latest.json`：

```text
https://github.com/dongfangbai-a/Reman/releases/latest/download/latest.json
```

安装包构建会生成 NSIS 安装器（同时作为更新包）和同名 `.sig`；发布时把安装器、`.sig` 和 `latest.json` 一起上传到 release。生成更新清单：

```bash
npm --prefix desktop run latest-json -- --version 0.1.0 --notes "第一版"
```

把安装器、`.sig` 和 `desktop/dist/latest.json` 一起上传到对应 tag 的 GitHub Release。`latest.json` 里的 `signature` 必须来自同一把更新私钥。

第一版可以先发布未签名安装包；Windows Authenticode 代码签名和更新签名是两套机制，不要混淆。
