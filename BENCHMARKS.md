# 全部基准测试汇总

[评测工具与复核说明](eval/README.md) · [历史证据索引](eval/EVIDENCE.md)

## 2026-11 三家对照

两个基准，同一个模型 `DeepSeek-V4.1-Flash-1017` + `high` 思考，每题每家跑 1 次（复测另有几场，见备注）：

- **Terminal-Bench**：七道题；结果是题目级 0/1（`reward`）。
- **ProgramBench**：三道题；结果是用例通过率（%），“解出”要求全部用例通过，三道题都没解出。

历史用时：TB 取 Harbor 的 `agent_execution`，PB 沿用 `run.json` 的 `elapsed_seconds`，可能包括环境准备和作品收集，不含判分。两者不是完全相同的计时区间。新 PB 试次另记[分段用时](eval/programbench/README.md#用时怎么算的)，不回填历史数据。

| 基准 | 题目 | agent | 结果 | 用时 | 命中 / 未命中 / 输出 | 花费 | 缓存命中率 | 备注 |
|---|---|---|---|---|---|---|---|---|
| Terminal-Bench | `embedding-drift-monitor` | reman | **1.00** | 16 分 38 秒 | 4.94M / 40k / 83k | ¥0.47 | 99.20% |  |
| Terminal-Bench | `embedding-drift-monitor` | cc | 0.00 | 12 分 24 秒 | 3.30M / 41k / 73k | ¥0.40 | 98.77% |  |
| Terminal-Bench | `embedding-drift-monitor` | dsh | **1.00** | 7 分 10 秒 | 2.50M / 45k / 56k | ¥0.32 | 98.21% |  |
| Terminal-Bench | `mp-checkpoint-consolidation` | reman | **1.00** | 27 分 51 秒 | 13.87M / 60k / 153k | ¥0.95 | 99.57% |  |
| Terminal-Bench | `mp-checkpoint-consolidation` | cc | **1.00** | 26 分 0 秒 | 15.02M / 74k / 203k | ¥1.18 | 99.51% |  |
| Terminal-Bench | `mp-checkpoint-consolidation` | dsh | **1.00** | 24 分 48 秒 | 6.45M / 86k / 108k | ¥0.65 | 98.69% |  |
| Terminal-Bench | `risk-scorer-replay` | reman | **1.00** | 20 分 20 秒 | 18.17M / 67k / 208k | ¥1.26 | 99.63% |  |
| Terminal-Bench | `risk-scorer-replay` | cc | 0.00 | 23 分 35 秒 | 23.32M / 101k / 238k | ¥1.52 | 99.57% |  |
| Terminal-Bench | `risk-scorer-replay` | dsh | 0.00 | 2 小时 44 分 | 43.41M / 315k / 312k | ¥2.43 | 99.28% |  |
| Terminal-Bench | `shadow-relay` | reman | **1.00** | 17 分 28 秒 | 12.05M / 73k / 168k | ¥0.99 | 99.40% |  |
| Terminal-Bench | `shadow-relay` | cc | **1.00** | 2 小时 9 分 | 99.83M / 308k / 1.10M | ¥6.72 | 99.69% |  |
| Terminal-Bench | `shadow-relay` | dsh | 0.00 | 31 分 46 秒 | 45.16M / 1.56M / 272k | ¥3.55 | 96.67% |  |
| Terminal-Bench | `react-lead-form` | reman | **1.00** | 8 分 43 秒 | 6.06M / 38k / 91k | ¥0.52 | 99.38% |  |
| Terminal-Bench | `react-lead-form` | cc | **1.00** | 8 分 31 秒 | 3.31M / 40k / 90k | ¥0.47 | 98.82% |  |
| Terminal-Bench | `react-lead-form` | dsh | **1.00** | 9 分 1 秒 | 2.37M / 24k / 82k | ¥0.40 | 99.02% |  |
| Terminal-Bench | `mvcc-lsm-compaction` | reman | **1.00** | 5 分 44 秒 | 1.32M / 21k / 38k | ¥0.20 | 98.46% |  |
| Terminal-Bench | `mvcc-lsm-compaction` | cc | **1.00** | 3 分 9 秒 | 381k / 23k / 28k | ¥0.14 | 94.40% |  |
| Terminal-Bench | `mvcc-lsm-compaction` | dsh | 0.00 | 2 分 39 秒 | 364k / 13k / 21k | ¥0.10 | 96.50% |  |
| Terminal-Bench | `wal-recovery-ordering` | reman | **1.00** | 7 分 20 秒 | 4.57M / 36k / 83k | ¥0.46 | 99.23% |  |
| Terminal-Bench | `wal-recovery-ordering` | cc | **1.00** | 5 分 16 秒 | 1.57M / 33k / 58k | ¥0.29 | 97.93% |  |
| Terminal-Bench | `wal-recovery-ordering` | dsh | **1.00** | 5 分 53 秒 | 1.96M / 23k / 67k | ¥0.33 | 98.82% |  |
| ProgramBench | `jplot` | reman | 92.94% | 38 分 5 秒 | 54.28M / 125k / 237k | ¥2.16 | 99.77% |  |
| ProgramBench | `jplot` | cc | 87.26% | 1 小时 35 分 | 122.19M / 591k / 769k | ¥6.11 | 99.52% |  |
| ProgramBench | `jplot` | dsh | 95.01% | 40 分 28 秒 | 68.74M / 165k / 208k | ¥2.37 | 99.76% |  |
| ProgramBench | `go-critic` | reman | 39.36% | 43 分 3 秒 | 42.61M / 112k / 242k | ¥1.93 | 99.74% |  |
| ProgramBench | `go-critic` | cc | 64.41% | 1 小时 56 分 | 123.62M / 421k / 802k | ¥6.10 | 99.66% |  |
| ProgramBench | `go-critic` | dsh | 65.41% | 41 分 32 秒 | 63.08M / 542k / 271k | ¥2.89 | 99.15% |  |
| ProgramBench | `typst` | reman | 50.90% | 25 分 22 秒 | 50.06M / 125k / 245k | ¥2.11 | 99.75% |  |
| ProgramBench | `typst` | cc | 52.97% | 39 分 20 秒 | 75.24M / 305k / 397k | ¥3.40 | 99.60% |  |
| ProgramBench | `typst` | dsh | 60.47% | 1 小时 15 分 | 231.99M / 1.14M / 589k | ¥8.14 | 99.51% |  |
| Terminal-Bench | `embedding-drift-monitor` | cc | **1.00** | 5 分 55 秒 | 1.13M / 35k / 45k | ¥0.24 | 96.98% | 复测 |
| Terminal-Bench | `risk-scorer-replay` | dsh | 0.00 | 15 分 2 秒 | 12.10M / 86k / 135k | ¥0.87 | 99.30% | 复测 |
| ProgramBench | `go-critic` | reman | 22.84% | 1 小时 1 分 | 89.96M / 738k / 490k | ¥4.50 | 99.19% | 复测（私聊题面） |
| ProgramBench | `go-critic` | reman | 59.65% | 47 分 50 秒 | 68.10M / 417k / 400k | ¥3.38 | 99.39% | 复测（直发题面） |
| ProgramBench | `go-critic` | reman | 68.40% | 38 分 33 秒 | 55.53M / 102k / 273k | ¥2.31 | 99.82% | 复测（整理文案 + 直发题面） |
| ProgramBench | `typst` | reman | 53.64% | 46 分 26 秒 | 81.94M / 486k / 362k | ¥3.57 | 99.41% | 复测（整理文案 + 直发题面） |

备注里的「复测」是紧跟其后重跑的场次，明细见各自的结论文档。

## 按 agent 汇总

TB 七道题；PB 三题；复测不进汇总。

| agent | TB 通过 | PB 通过 | TB 用时 | TB 花费 | PB 用时 | PB 花费 | 合计用时 | 合计用量 | 合计花费 |
|---|---|---|---|---|---|---|---|---|---|
| reman | **7/7** | 0/3（56.74%） | 1 小时 44 分 | ¥4.85 | 1 小时 46 分 | ¥6.20 | 3 小时 31 分 | 207.94M / 696k / 1.55M | ¥11.05 |
| cc | **5/7** | 0/3（63.26%） | 3 小时 28 分 | ¥10.73 | 4 小时 11 分 | ¥15.61 | 7 小时 38 分 | 467.78M / 1.94M / 3.76M | ¥26.33 |
| dsh | **4/7** | 0/3（69.09%） | 4 小时 6 分 | ¥7.78 | 2 小时 37 分 | ¥13.39 | 6 小时 43 分 | 466.01M / 3.91M / 1.99M | ¥21.18 |

PB 括号内是三道题通过的用例数之和除以全部用例数之和，不是三个百分比的算术平均；只有全部用例通过才算解出一道题。
合计用量是「命中 / 未命中 / 输出」的 token 数，口径和明细表一致（TB 七题加 PB 三题首跑，不含复测）。

## 初步结论

题目只选了 10 道（Terminal-Bench 7 道、ProgramBench 3 道），每题每家只跑 1 次，测试用的模型本身也不太稳定；
样本这么少，下面只能算模糊判断，不能当结论：

- 三个 agent 的缓存命中率都很高。
- 任务通过率上看不出 reman 有什么优势，但也不比 cc、dsh 差。
- 耗时较久的任务上，reman 似乎在用时和花费两方面有些优势。

这三条的细节见 [Terminal-Bench 结果](eval/terminal-bench/RESULTS.md)、[其余四题结果](eval/terminal-bench/EXTRA-RESULTS.md)、
[PB 结果](eval/programbench/RESULTS.md)。

## 说明

- **模型**：三家都走 DeepSeek 官方 API 接口的 `DeepSeek-V4.1-Flash-1017`，思考强度 `high`。
- **reman 只用一个成员**：每道题都是单个 AI 成员独自做完，没有真人参与，也没有开多成员协作；
  所以表里的成绩是「一个成员 + 运行时」的成绩，不是多成员协作的效果。
- 数据来源：首批三份 `results.json`（两套基准各一份，另有一份总表）。`node eval/verify-benchmarks.mjs` 核对上面的明细和汇总；有[原始证据](eval/EVIDENCE.md)时，用 `node eval/collect-results.mjs --batch 2026-11 --verify` 只读复核三份成绩。
- 汇总里的 TB 是七道题，PB 是三题；六场复测只在上表里，不进汇总。
- 选题标准见各目录的 `TASKS.md`。

## FrontierHarness v1.1（62 题 × 4 次任务）

数据集 `frontier-harness-eval@v1.1.0`：62 道题。仍然是单个 AI 成员独自做完，
`DeepSeek-V4.1-Flash-1017` + `max` 思考、英文题面、上下文窗口 524288；每题 4 次任务，共 248 次。

指标按榜单口径：
通过率（Pass rate）= 通过次数 ÷ 计分次数；
平均每次任务花费（Average cost per task）= 总花费 ÷ 次数；
平均每次任务用时（Average time per task）= 总用时 ÷ 次数；
每次通过花费（Cost per pass）= 总花费 ÷ 通过次数；
每次通过用时（Time per pass）= 总用时 ÷ 通过次数（超时但判分有结果的算计分，基础设施失败不计分）。
花费按 Baseten 官方价目（缓存命中 $0.007、未命中输入 $0.3、输出 $1.2 / 百万 token）。

236 场取 Harbor 用量，12 场超时取[已记录请求的补录](eval/terminal-bench/usage-2026-12-05.json)。
按已记录的 1,184,972,416 命中、18,949,730 未命中和 15,353,029 输出 Token 折算，合计 **$32.403360712**。
超时现场另有 8 条在途请求未回报用量，未估算费用。这里复现的是评测口径，不是上游最终账单。
[核验方法](eval/README.md#用量与计价复核)：`node eval/collect-results.mjs --batch 2026-12-05 --verify`。

时间口径：本机容器实测，未含远端 sandbox 的开销（榜单的 time 指标同为 agent 运行时间口径，不含沙箱建/收与排队）。

| 指标 | 数值 | 同模型档榜单位置 |
|---|---|---|
| 通过率 | **66.5%**（165 / 248） | **与 KimiCode 并列第 4**（前三：ZCode 69.0%、Claude Code 68.1%、Codex CLI 67.3%） |
| 平均每次任务花费 | **$0.131** | **第 4 便宜**（更便宜：OpenCode v1 $0.108、Maka $0.117、Pi $0.129） |
| 平均每次任务用时 | **11.1 分** | **最快**（榜单最快是 OpenCode v2，27 分 08 秒） |
| 每次通过花费 | **$0.196** | **第 3 便宜**（更便宜：OpenCode v1 $0.177、Maka $0.193） |
| 每次通过用时 | **16.6 分** | **最快**（榜单最快是 OpenCode v2，40 分 03 秒） |


逐场明细见 [FrontierHarness 结果](eval/terminal-bench/RESULTS-frontier-harness-v1.1-deepseek-v4.1-flash.md)。
