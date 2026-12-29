# eval：agent 脚手架的基准测试

维护两套基准：[Terminal-Bench](terminal-bench/README.md) 和 [ProgramBench](programbench/README.md)。前者由 Harbor 执行任务和判分，后者根据二进制和文档重建程序。历史成绩见 [BENCHMARKS.md](../BENCHMARKS.md)。

## 从哪里开始

所有命令从仓库根目录运行。**只核验历史成绩不需要 Docker、Harbor、真实模型或桌面运行库。** 未发布的新包不是历史 Release 附件，不能用旧 `.tar.gz` 代替。

| 目标 | 入口 | 最少需要 |
|---|---|---|
| 首批文档、价格、总表和分表是否一致 | `node eval/verify-benchmarks.mjs` | Node.js 24.2+，仓库中的公开文件 |
| 从原始记录重算指定批次 | [按批次核验](#按批次核验) | 加该批次证据或 V2 恢复记录 |
| 检查、恢复、制作 V2 包 | [生成最小核验包](#生成最小核验包) | 已有包或该批次证据 |
| 检查执行参数 | [启动前预演](#启动前预演) | Python 3.11+ |
| 实际运行新实验，可能产生费用 | [TB](terminal-bench/README.md) / [PB](programbench/README.md) | Docker、离线包、凭据及各自的评测环境 |
| 分析上下文长度与压缩 | [单场诊断](#单场诊断) | 明确指定的本地事件文件或静态评测快照 |

历史条件、失误与排错笔记分见 [TB](terminal-bench/HISTORY.md)、[PB](programbench/HISTORY.md)。历史说明不是可直接执行的当前配置。

## 启动前预演

以下命令只检查参数和显示计划，不启动容器、Harbor、代理或模型，不查凭据，不创建证据目录。需要 Python 3.11+，在仓库根目录执行：

```bash
bash eval/terminal-bench/compare.sh -a reman -i embedding-drift-monitor -c 524288 --dry-run
python eval/programbench/run.py --agent cc --task rs__jplot.2a54bcc --context 524288 --dry-run
python eval/programbench/eval.py example-run --dry-run
python -B -X utf8 eval/test_launch.py
```

两套入口共用 [launch.py](launch.py) 的配置校验，默认值和模型命名约定不同，见 [TB](terminal-bench/README.md#预演与参数) 和 [PB](programbench/README.md#怎么跑)。`launch.json` 是实际传入启动器的配置，不是上游回执。新试次不自动进入已有正式批次。

## 准备离线包

只有新实验才需要此步。使用完整仓库、Node.js 24.2+、Linux x64 容器、Docker、`tar` 和 `curl`。三家构建脚本共用 `eval/.cache/build/`，TB 和 PB 都从这里取包。构建会下载依赖并写本地目录；默认不需要私有转发脚本。如容器联网需代理，显式设置不含凭据的 `CONTAINER_PROXY`，宿主机 `curl` 的代理另行配置。

```bash
node eval/terminal-bench/bundle.mjs          # Reman；也准备 dsh 所需的 Linux Node 归档
node eval/terminal-bench/claude-bundle.mjs   # 只跑 CC 时只需此命令
node eval/terminal-bench/dsh-bundle.mjs      # 先确认 Node 归档存在
```

已有包默认复用。源码或依赖变更后先保留需要的旧版本，再决定是否用 `--force` 重建。不要把离线包、运行目录或凭据作为成绩附件。

TB、PB 仅在 Reman 试次的 `models.json` 中给主模型开启 `allowMemberAllocation`，并将同一供应商和模型名设为 `defaultSubMemberModel`。主成员可创建使用该模型的协作者，搜索供应商不参与分配。发题前会核对运行时加载的模型与授权。旧包不支持这些字段，须先保留旧包，再用 `node eval/terminal-bench/bundle.mjs --force` 重建；TB 如指定了 `REMAN_EVAL_BUNDLE`，也要指向兼容的包。

## 按批次核验

只核对首批文档与仓库内的 JSON 时，不必下载证据。工具按清单从总表重算汇总，并对照分表、价格和文档；这不能证明原始运行的真实性：

```bash
node eval/verify-benchmarks.mjs
```

有 V2 包时先[检查并恢复](#生成最小核验包)。如确需使用历史结果，按[历史证据索引](EVIDENCE.md)核对摘要，仅在隔离目录取出所需 JSON。将下例 `restore/eval/evidence` 替换为直接包含 `terminal-bench/` 或 `programbench/` 的目录。历史包可能含敏感文件，核对成绩无需 artifacts 包。

| 批次 | 需要的结果包 | `--verify` 核对范围 |
|---|---|---|
| `2026-11` | 同批的 `terminal-bench` 和 `programbench` 两包 | TB 23 场、PB 13 场；逐行和逐项汇总核对三份正式 JSON。6 场复测只列明细，三家各有 10 场首跑。`extra` 是历史标志，不排除在首跑汇总外。 |
| `2026-12-05` | 同批的 `terminal-bench` 包，配合仓库中的[超时补录](terminal-bench/usage-2026-12-05.json) | FrontierHarness 62 题各 4 次，按同题执行开始时间排序。逐场核对[报告](terminal-bench/RESULTS-frontier-harness-v1.1-deepseek-v4.1-flash.md)的轮次、判分、时长（容差 1 秒）和显示用量；复算并核对总表中的通过率、每场和每次通过的费用与时间，不验证外部排名。 |

```bash
node eval/collect-results.mjs --batch 2026-11 --evidence restore/eval/evidence --verify
# 首批也可同时对照 BENCHMARKS.md（含三家首跑用量、费用和 PB 用例总通过率）
node eval/verify-benchmarks.mjs --evidence restore/eval/evidence
node eval/collect-results.mjs --batch 2026-12-05 --evidence restore/eval/evidence --verify
```

不传 `--evidence` 时，按清单在 `eval/evidence/` 和 `eval/evidence/archive/<目录>/` 中定位。每个运行名必须只有一个匹配；若有多份，显式指定一处。无关运行不参与计算。缺失、重复、判分无效或核验不符都会返回非零退出码。两个历史批次均为每个 TB 作业一个试次。

```bash
# 只看统计，不改文件
node eval/collect-results.mjs --batch 2026-11
# 导出到全新目录；父目录须存在，拒绝覆盖，不能与 --verify 合用
node eval/collect-results.mjs --batch 2026-11 --out eval/.review-2026-11
```

导出包括总表和该批次涉及的基准分表。文件内 `evidence` 为可移植的逻辑路径（`eval/evidence/...`），不记录本机实际存放位置。正式总表 [results.json](results.json) 只代表首批，不是所有批次的合计。

## 数据来源与口径

- [batches.json](batches.json) 定义每批的统计规则、配置模型、价格快照及复测名单，运行清单只取自 [evidence-batches.json](evidence-batches.json) 的同名批次。模型配置不证明实际路由；旧 PB 记录没有逐场模型字段。当前工具用于复核已登记的历史批次，不扫描目录发现新实验。
- TB 使用试次的 `result.json`，用时取 `agent_execution`，未命中输入为累计输入减缓存命中。超时但有有效判分的试次仍计分。PB 读取 `run.json` 和对应的 `.eval.json`；`input` 已是未命中输入，`cacheRead` 是缓存命中。沿用历史 `elapsed_seconds`，可能包括准备与收集时间，不含判分。
- 新实验中，两套启动器都按 dsh 的 `(turn, step)` 去重并取最后一次 `step_end`，缺少编号的事件逐条计入。缺报不补零。dsh 的可选缓存写入量计入未命中输入，TB 的累计输入还含缓存读取量，PB 单列缓存读取量。历史批次使用保存的结果，不按新版事件解析回填。
- 按批次指定币种和每百万 Token 单价计算，不能跨币种直接合计。用量或价格未知时费用为 `null`，不以零替代。首批按 DeepSeek 当时的人民币价逐行舍入；FrontierHarness 按 Baseten 的美元价折算。`pricing.json` 仅用于独立估算，不能改变正式成绩。
- `evidence/` 是原始证据，`.local/` 可能有独有资料，`.cache/datasets/` 可能是历史版本。Git 忽略不代表可以删除或重新下载等价版本。`.cache/tools/` 和 `.cache/build/` 是工具与构建环境，清理前也要确认可恢复。

## 用量与计价复核

`usageSource` 区分 TB 的 `agent_result`、PB 的 `run.usage` 和超时补录的 `model_requests`。两批都用 `(命中 × 命中价 + 未命中 × 输入价 + 输出 × 输出价) / 1,000,000`。`--verify` 还对比仓库中登记的 `usageSha256`：对 `[[币种, 命中价, 输入价, 输出价], 逐场数组]` 做 `JSON.stringify`，无末尾换行，按 UTF-8 取 SHA-256。逐场数组按清单顺序，每行是 `[逻辑证据路径, 来源, completed或null, unreported或null, 命中, 未命中, 输出]`。这能发现显示舍入掩盖的差异，但不能代替审计上游账单。

12 月 236 场来自 Harbor，另 12 场是 `AgentTimeoutError`，三段均缺失。只按运行名和试次标识匹配补录，不覆盖部分或完整回报。补录来自试次挂载的 `model_requests`，其中 1,014 条已完成请求有三段用量，另 8 条在途请求没有回报，单列为 `unreported`，不估算，也不推断免费。248 场已记录用量折算 **$32.403360712**；每次通过的分子包含未通过场次的费用和用时。时间戳按毫秒解析。

日常收集、核验和打包都不打开数据库。仅持有可信、已停止且无 WAL/SHM/日志的本地评测快照时，才可另行复查补录：

```bash
node eval/terminal-bench/tools/timeout-usage.mjs --tb-live eval/evidence/tb-live --check
```

去掉 `--check` 仅向标准输出打印结构化补录。可用 `--evidence` 指定原始结果根目录；不能用恢复记录代替原件。脚本只从明确指定的目录按挂载末段精确匹配，拒绝猜测、重复、链接、异常模型和不完整的已完成请求。以 `mode=ro&immutable=1` 查询静态快照，**不要对运行中的库使用**。不需要取回历史 artifacts 包。

## 生成最小核验包

`pack-evidence.mjs` 按正式运行清单读判分与用量，逐项核验通过才导出。不遍历复制运行现场，不生成 artifacts。无需凭据或 Docker。`--batch` 必填，`--evidence` 与收集器含义相同。不指定 `--out` 时仅在内存预演。下面以首批为例，导出和恢复都要求目标目录尚不存在、父目录已存在：

```bash
node eval/pack-evidence.mjs --batch 2026-11 --dry-run
node eval/pack-evidence.mjs --batch 2026-11 --out eval/.scores-11
node eval/pack-evidence.mjs --batch 2026-11 --check eval/.scores-11
node eval/pack-evidence.mjs --batch 2026-11 --check eval/.scores-11 --restore eval/.restore-11
node eval/collect-results.mjs --batch 2026-11 --evidence eval/.restore-11/eval/evidence --verify
```

输出只有 `<批次>-scores.json.gz` 和 `manifest.json`，不混放其他文件。清单记录实际场次、分基准数量、三段单价、缺字段场次、补录场次、未回报请求数、大小和包的 SHA-256。`--check` 使用仓库的批次定义及正式报告重新核验，不读取本机原始证据。包和清单一起被替换时，单靠它们不能证明来源；分发时应另行公布可信摘要。

`reman-scores-v2` 仅含批次和运行标识、执行秒数、用量来源、命中/未命中/输出 Token；TB 另有试次标识、开始时间戳和 reward，补录另记已完成和未回报请求数。PB 只保留逐条测试状态，不包含测试名称与日志。`--restore` 重建最小 JSON，补录放在 `reman_usage` 而不是伪造 `agent_result`。恢复后可直接核验，无需另取补录文件或数据库。它不是运行备份，不能复现任务执行过程。预演版 v1 缺少来源信息，不作为 v2 接收。

不再支持 `--index-only` 或 `--release-tag`。生成、检查、恢复都不改写正式发布索引、历史结果或旧归档，也不上传文件。

## 单场诊断

[inspect-context.mjs](inspect-context.mjs) 取代 TB 的 `compactions.mjs`、`ourtiming.mjs` 和 PB 的 `usage.mjs`。显式传入同一 agent 的一个或多个文件，不扫描活动目录。CC 用 `claude-code.txt` 或 `cc-transcript.jsonl`，dsh 用 `events.jsonl` 或 `agent.log`，Reman 只用可信、已停止、无 WAL/SHM 的评测快照。以下路径请替换为实际文件：

```bash
node eval/inspect-context.mjs --agent cc example/cc-transcript.jsonl
node eval/inspect-context.mjs --agent dsh example/events.jsonl
node eval/inspect-context.mjs --agent reman example/reman-data/runtime.sqlite
```

CC 按消息 ID 去重，dsh 按已有的 turn/step 去重，Reman 取 `response` 请求的累计输入。长度比上一条减少超过 40% 且超过 50,000 Token 时记一次推测压缩；未知长度会中断相邻比较。`peak` 是最大观测值；`spanSeconds` 是 Reman 从首条请求开始到最后已记录结束的跨度，**均不作为正式判分或计时**。PB 运行汇总用 `python eval/programbench/eval.py --all`，首批 TB 汇总用 `node eval/terminal-bench/tools/report.mjs --batch 2026-11 --saved`。

## 离线回归

只用 Node 和 Python 标准库，测试使用独立样例与临时目录，串行执行，不需要下载历史包：

```bash
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 eval/collect-results.test.mjs eval/pack-evidence.test.mjs eval/usage.test.mjs eval/tools.test.mjs
python -B -X utf8 eval/test_launch.py
node eval/verify-benchmarks.mjs
```
