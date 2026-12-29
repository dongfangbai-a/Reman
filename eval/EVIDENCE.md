# 基准测试的核验证据

新生成的[最小核验包](README.md#生成最小核验包)只含结构化成绩和独立清单，不含数据库、凭据文件、原始日志、题面或作品。下表是历史发布索引，不代表这些旧附件已经替换。

## 怎么用

优先用仓库自带的首批核验命令 `node eval/verify-benchmarks.mjs`，或使用可信来源提供的 [V2 核验包](README.md#生成最小核验包)。以下旧附件不是 V2 格式，不能直接交给 `--check`。

确需从历史包复算时，按[批次核验说明](README.md#按批次核验)选择结果包，先核对下表 SHA-256。只在独立目录提取所需的普通 JSON：TB 为试次 `result.json`，PB 为 `run.json` 和任务 `.eval.json`。不要提取数据库、凭据、链接、可执行文件或 artifacts，不覆盖已有现场。旧包本身按敏感资料处理，不直接运行或转发。

## 历史批次

下表运行数是整批数量，不是每个文件的独立覆盖数。旧版 11 月 PB 包及两批 artifacts 包包含运行数据库、配置及本地凭据文件；历史文本替换不能证明这些文件适合公开。不要重新分发历史包。

| 批次 | 包 | 大小 | sha256 | 文件数 | 整批运行 | 打包时的代码提交 |
|---|---|---|---|---|---|---|
| 2026-11 | [`2026-11-artifacts.tar.gz`](https://github.com/dongfangbai-a/Reman/releases/download/v0.1.0/2026-11-artifacts.tar.gz) | 697.2M | `4254f9658f1c90c0787ee2ad41583629595eb4ddd5489019b54e239e4b9f8440` | — | 36 个 | `7215c37` |
| 2026-11 | [`2026-11-programbench.tar.gz`](https://github.com/dongfangbai-a/Reman/releases/download/v0.1.0/2026-11-programbench.tar.gz) | 81.1M | `e45c7c0cb65fca8217f00d6dbc6a82a1ac758617f2dd69edc591c2b39a3b6acd` | — | 36 个 | `7215c37` |
| 2026-11 | [`2026-11-terminal-bench.tar.gz`](https://github.com/dongfangbai-a/Reman/releases/download/v0.1.0/2026-11-terminal-bench.tar.gz) | 46.2M | `e5ab560f65c4af6d1710a4bbc7caa35139ab6b945e0ccb043d181b416d0d4365` | — | 36 个 | `7215c37` |
| 2026-12-05 | [`2026-12-05-artifacts.tar.gz`](https://github.com/dongfangbai-a/Reman/releases/download/v0.1.1/2026-12-05-artifacts.tar.gz) | 190.7M | `6158dc6c41de06b547f80c7f40f6bec904c361ac5120ea37a8fb7305dfcbd5a0` | 4949 | 248 个 | `b158ca5` |
| 2026-12-05 | [`2026-12-05-terminal-bench.tar.gz`](https://github.com/dongfangbai-a/Reman/releases/download/v0.1.1/2026-12-05-terminal-bench.tar.gz) | 1.7M | `ea399c22eff096069167a1c6f9d4ddd031695a732537602a20a4cc7fdd893f98` | 3032 | 248 个 | `b158ca5` |

## 历史打包器的文本替换范围

以下是旧脚本尝试替换的模式，非完整性保证；旧脚本跳过超过 64 MiB 的文件：

- API 密钥：`sk-<redacted>`
- Bearer 令牌：`Bearer <redacted>`
- Windows 用户目录：`<user-dir>`
- Git Bash 路径：`<user-dir>`
- 本机用户名：`<user>`

## 每一行结果属于哪个批次

| 运行目录 | 基准 | 题目 | agent | 结果 | 用时 | 批次 |
|---|---|---|---|---|---|---|
| `1114-2029-reman-go-critic__go-critic.9aea378` | ProgramBench | `go-critic` | reman | 355/902 | 2583 秒 | 2026-11 |
| `1115-0041-reman-go-critic__go-critic.9aea378` | ProgramBench | `go-critic` | reman | 206/902 | 3683 秒 | 2026-11 |
| `1115-0230-reman-go-critic__go-critic.9aea378` | ProgramBench | `go-critic` | reman | 538/902 | 2870 秒 | 2026-11 |
| `1115-0826-reman-go-critic__go-critic.9aea378` | ProgramBench | `go-critic` | reman | 617/902 | 2313 秒 | 2026-11 |
| `1114-2030-cc-go-critic__go-critic.9aea378` | ProgramBench | `go-critic` | cc | 581/902 | 6947 秒 | 2026-11 |
| `1114-2030-dsh-go-critic__go-critic.9aea378` | ProgramBench | `go-critic` | dsh | 590/902 | 2492 秒 | 2026-11 |
| `1114-1810-reman-rs__jplot.2a54bcc` | ProgramBench | `jplot` | reman | 671/722 | 2285 秒 | 2026-11 |
| `1114-1810-cc-rs__jplot.2a54bcc` | ProgramBench | `jplot` | cc | 630/722 | 5724 秒 | 2026-11 |
| `1114-1811-dsh-rs__jplot.2a54bcc` | ProgramBench | `jplot` | dsh | 686/722 | 2428 秒 | 2026-11 |
| `1114-2305-reman-typst__typst.88356d0` | ProgramBench | `typst` | reman | 909/1786 | 1522 秒 | 2026-11 |
| `1115-0721-reman-typst__typst.88356d0` | ProgramBench | `typst` | reman | 958/1786 | 2786 秒 | 2026-11 |
| `1114-2306-cc-typst__typst.88356d0` | ProgramBench | `typst` | cc | 946/1786 | 2360 秒 | 2026-11 |
| `1114-2306-dsh-typst__typst.88356d0` | ProgramBench | `typst` | dsh | 1080/1786 | 4496 秒 | 2026-11 |
| `reman-1112-1808` | Terminal-Bench | `embedding-drift-monitor` | reman | 1.00 | 998 秒 | 2026-11 |
| `cc-1112-1702` | Terminal-Bench | `embedding-drift-monitor` | cc | 0.00 | 744 秒 | 2026-11 |
| `cc-1115-0150` | Terminal-Bench | `embedding-drift-monitor` | cc | 1.00 | 356 秒 | 2026-11 |
| `dsh-1112-1341` | Terminal-Bench | `embedding-drift-monitor` | dsh | 1.00 | 430 秒 | 2026-11 |
| `reman-1112-1827` | Terminal-Bench | `mp-checkpoint-consolidation` | reman | 1.00 | 1671 秒 | 2026-11 |
| `cc-1112-1741` | Terminal-Bench | `mp-checkpoint-consolidation` | cc | 1.00 | 1560 秒 | 2026-11 |
| `dsh-1112-1635` | Terminal-Bench | `mp-checkpoint-consolidation` | dsh | 1.00 | 1488 秒 | 2026-11 |
| `reman-1113-2258` | Terminal-Bench | `mvcc-lsm-compaction` | reman | 1.00 | 344 秒 | 2026-11 |
| `cc-1113-2317` | Terminal-Bench | `mvcc-lsm-compaction` | cc | 1.00 | 189 秒 | 2026-11 |
| `dsh-1113-2258` | Terminal-Bench | `mvcc-lsm-compaction` | dsh | 0.00 | 159 秒 | 2026-11 |
| `reman-1113-2235` | Terminal-Bench | `react-lead-form` | reman | 1.00 | 523 秒 | 2026-11 |
| `cc-1113-2316` | Terminal-Bench | `react-lead-form` | cc | 1.00 | 511 秒 | 2026-11 |
| `dsh-1113-2238` | Terminal-Bench | `react-lead-form` | dsh | 1.00 | 541 秒 | 2026-11 |
| `reman-1112-1856` | Terminal-Bench | `risk-scorer-replay` | reman | 1.00 | 1220 秒 | 2026-11 |
| `cc-1112-1716` | Terminal-Bench | `risk-scorer-replay` | cc | 0.00 | 1415 秒 | 2026-11 |
| `dsh-1112-1349` | Terminal-Bench | `risk-scorer-replay` | dsh | 0.00 | 9863 秒 | 2026-11 |
| `dsh-1115-0157` | Terminal-Bench | `risk-scorer-replay` | dsh | 0.00 | 903 秒 | 2026-11 |
| `reman-1113-2124` | Terminal-Bench | `shadow-relay` | reman | 1.00 | 1048 秒 | 2026-11 |
| `cc-1113-2124` | Terminal-Bench | `shadow-relay` | cc | 1.00 | 7737 秒 | 2026-11 |
| `dsh-1113-2124` | Terminal-Bench | `shadow-relay` | dsh | 0.00 | 1906 秒 | 2026-11 |
| `reman-1114-0015` | Terminal-Bench | `wal-recovery-ordering` | reman | 1.00 | 440 秒 | 2026-11 |
| `cc-1114-1708` | Terminal-Bench | `wal-recovery-ordering` | cc | 1.00 | 316 秒 | 2026-11 |
| `dsh-1114-1717` | Terminal-Bench | `wal-recovery-ordering` | dsh | 1.00 | 353 秒 | 2026-11 |

