# 第三方组件

项目本身用 MIT 许可（见 [LICENSE](LICENSE)）。仓库里随代码一起分发的第三方内容列在这里。

| 组件 | 版本 | 在哪 | 许可 |
|---|---|---|---|
| curl | 8.23.0（8.23.0_8，win64 mingw，x64） | `vendor/curl/curl.exe` | curl 的许可，见 `vendor/curl/COPYING.txt` |
| curl 编进去的库 | brotli、libpsl、LibreSSL、libssh2、nghttp2、ngtcp2、nghttp3、zlib、zstd | `vendor/curl/dep/` | 各自目录里的许可文件 |
| ripgrep | 16.0.0（x86_64-pc-windows-msvc） | `vendor/ripgrep/rg.exe` | Unlicense 或 MIT，见 `vendor/ripgrep/` |

curl 的来源地址、压缩包和 `curl.exe` 的 SHA-256、升级步骤，写在 [vendor/curl/README.md](vendor/curl/README.md)。

ripgrep 的来源地址、压缩包和 `rg.exe` 的 SHA-256、升级步骤，写在 [vendor/ripgrep/README.md](vendor/ripgrep/README.md)。

npm 依赖不随仓库分发，装依赖时由各包自己带来，许可在各自的 `node_modules` 里。

| 组件 | 版本 | 在哪 | 许可 |
|---|---|---|---|
| pdf-lib | 1.17.1 | npm 依赖 | MIT |
| @pdf-lib/fontkit | 1.1.1 | npm 依赖 | MIT |
| Winston | 3.19.0 | 生产 npm 依赖，随 Windows 桌面运行时组装 | MIT |

Winston 使用内置的 File Transport。其新增的间接依赖为 MIT 或 ISC（`inherits`）。精确版本与许可记录见 `package-lock.json`，对应许可文件随桌面运行时的 `node_modules` 分发。

OfficeCLI 是用户自行安装的可选外部依赖，不随本仓库、npm 依赖或安装包分发，因此不列在本表。
