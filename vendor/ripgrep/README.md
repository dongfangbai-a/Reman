# ripgrep

运行时自带的 `rg`：模型用 shell 搜索文件时常直接写 `rg`，而 Git Bash 和 PortableGit 都不带它。见 `src/shells/bundledTools.ts`。

- 来源：ripgrep 的 GitHub Release <https://github.com/BurntSushi/ripgrep/releases/tag/16.0.0>，16.0.0，`ripgrep-16.0.0-x86_64-pc-windows-msvc.zip`。
- 下载的压缩包 SHA-256 `f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931`，和发布页的 `.sha256` 一致。
- 只取了 `rg.exe`（SHA-256 `a140ac0ec5346e6aa59e13bdb09f001237632bafcede54c13b885e08efcecf64`）和许可证 `COPYING`、`LICENSE-MIT`、`UNLICENSE`。
- 打包时 `desktop/scripts/stage-runtime.mjs` 把它放到运行时资源的 `bin/rg.exe`；运行时启动 shell 和终端时把 `bin` 追加到 PATH 末尾，系统里已装的 `rg` 优先。
- 升级：从 Release 下新版 zip，核对 `.sha256`，换掉这些文件并更新版本号。
