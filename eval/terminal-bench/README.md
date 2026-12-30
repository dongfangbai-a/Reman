# Terminal-Bench：用 Harbor 执行和判分

[返回评测入口](../README.md) · [正式成绩](../../BENCHMARKS.md) · [选题记录](TASKS.md) · [历史笔记](HISTORY.md)

这里说明如何跑**新实验**。只核验历史成绩请按[批次核验](../README.md#按批次核验)操作，无须安装 Harbor、下载题目或运行模型。

## 预演与参数

从仓库根目录运行。Git Bash 入口 `compare.sh` 调用 Python 3.11+ 的 [compare.py](compare.py)，也可直接运行 Python 脚本：

```bash
bash eval/terminal-bench/compare.sh -a reman -i embedding-drift-monitor --dry-run \
  -m deepseek/deepseek-flash -c 524288 -e high --max-output 65536 -t 10800
```

预演输出 JSON，不访问凭据、容器、代理或 Harbor，不生成现场；不代表模型可用、题目存在或路由已核实。

| 参数 | 默认与约定 |
|---|---|
| `-a/--agent`、`-i/--include` | `reman`、`cc` 或 `dsh`；题名或 glob，可重复 `-i`。每题一次，单并发。 |
| `-m/--model` | `provider/model`。默认模型 ID `deepseek-flash`。CC 读取 `CC_MODEL` 后回退 `MODEL`，另两家读取 `MODEL`，命令行优先。CC 的 Harbor 前缀固定为 `anthropic/`，三家的 `client_model` 都是去掉第一个前缀后的 ID。 |
| `-c/--context` | 覆盖 `CONTEXT_WINDOW`。两者均未设时按 `REMAN_WINDOW`、`DSH_WINDOW`、`CC_WINDOW`，分别默认 500000、480000、440000；`CC_COMPACT_PCT` 默认 80。 |
| `-e/--effort` | 覆盖 `EFFORT`，默认 `high`。共同档位 `low`、`high`、`max`；CC 和 Reman 还支持 `medium`、`xhigh`，dsh 还支持 `off`。 |
| `--max-output` | 覆盖 `MAX_OUTPUT_TOKENS`，默认 65536。`none` 或空环境值表示由客户端决定，不保证无限输出。 |
| `-t/--timeout` | 覆盖 `REMAN_EVAL_TIMEOUT_SEC`，默认 10800 秒。传给 Harbor 的 `max_timeout_sec` 是上限，题目本身更短则按题目时限。 |

三家默认窗口是历史上用于近似对齐压缩触发点的不同设置，不是相同窗口。比较时须报告实际参数，特别是 dsh 会为输出预留预算。统一窗口不保证统一触发点。额外支持 `--quiet`、`--force-build`、`--no-delete`；未知 Harbor 参数不会透传。

## 准备真实运行

1. 使用隔离环境、Docker Linux 容器和可信任务。参考版本为 Python 3.12、Harbor 0.25.0（`python -m pip install harbor==0.25.0`）。入口优先使用 `HARBOR_BIN` 指定的可执行文件，其次是本机 `eval/.cache/tools/bin/harbor.exe`，再查 `PATH` 中的 `harbor`。
2. 将 `DATASET` 指向含各题目录的数据集，默认 `eval/.cache/datasets/terminal-bench`。需要下载时用**新目录**，例：`harbor download terminal-bench/terminal-bench@4.0.0 -o eval/.cache/datasets/tb-4`，再将 `DATASET` 指向下载后的实际题目父目录。不要覆盖历史版本。
3. 按[离线包说明](../README.md#准备离线包)构建所选 agent 的包。Reman 可用 `REMAN_EVAL_BUNDLE` 指定替代包。
4. 通过进程环境显式提供评测专用凭据：Reman 优先 `REMAN_EVAL_API_KEY`，CC 优先 `CC_API_KEY`，两者也可用 `DEEPSEEK_API_KEY`，dsh 使用 `DEEPSEEK_API_KEY`。不再读取桌面运行库。端点分别由 `REMAN_EVAL_BASE_URL`、`CC_BASE_URL`、`DSH_EVAL_BASE_URL` 指定；请先确认协议、费用及凭据归属。CC 默认使用 DeepSeek 的 Anthropic 兼容端点。CC、dsh 可显式设置无凭据的 `CONTAINER_PROXY`，不自动启动转发服务。
5. 确认预演结果后去掉 `--dry-run` 才会实际执行，可能付费。Reman 开启无人值守，允许工具自动执行和创建协作者；本机与容器均不要提供与实验无关的凭据、挂载或权限。

## 现场与计时

每个作业写入 `eval/evidence/terminal-bench/<agent>-<标识>/`，标识默认包含时间和题名，可用 `STAMP` 指定。已有目录不复用。`launch.json` 是启动参数摘要，`harbor-input.json` 是本机作业配置，可能含代理地址和挂载路径。`LIVE_DATA_DIR` 只适用于单个明确的 Reman 题目，必须指向新目录。Reman 默认保留容器；CC、dsh 要保留请加 `--no-delete`。

Harbor 在各试次目录写 `result.json`，正式用时取 `agent_execution`。Reman 将题面作为用户输入发到成员时间线，用 `work/wait` 区分忙碌、彻底空闲和异常停止；主成员正常收工后还检查协作者。正常收尾时 `agent_result.metadata` 另记 `prepareSeconds`、`agentSeconds`（发题至结束）、`collectSeconds`。外层超时可能缺少这些数据；有判分就保留，不能把超时直接改为零分或零用量。

- [Reman 适配器](reman_agent.py) 负责配置模型、建成员、等待与收尾；[容器探针](container/probe.mjs) 也供 PB 使用。
- [Claude Code 适配器](claude_code_npm.py) 只替换离线安装流程，判分和用量解析沿用 Harbor。
- [dsh 适配器](dsh_agent.py) 使用 headless profile 和两套基准共用的 [模型补丁](../launch.py)。

## 查看与复核

```bash
# 不需要原始证据：查看 11 月 TB 首跑分表汇总
node eval/terminal-bench/tools/report.mjs --batch 2026-11 --saved
# 有完整批次证据时：从指定证据重算并显示 TB 明细
node eval/terminal-bench/tools/report.mjs --batch 2026-12-05 --evidence restore/eval/evidence
```

`report.mjs` 只显示已登记批次。新作业直接看试次 `result.json`；完整本地现场可另做[上下文诊断](../README.md#单场诊断)。不要在宿主机用原现场启动运行时。

补判分优先参阅 `harbor job regrade --help`。它要求受支持的独立 verifier、任务版本及完整原始产物，使用新输出目录，不等同于核对已有成绩。旧 `rescore.sh` 依赖私有补丁脚本、按题名挑容器且假设所有题都收集 Git patch，已停用；最小公开包不能重新判题。

## 历史实验

[最初三题](RESULTS.md) · [加测设计](EXTRA.md) · [加测结果](EXTRA-RESULTS.md) · [FrontierHarness 四轮结果](RESULTS-frontier-harness-v1.1-deepseek-v4.1-flash.md)。这些记录保留当时的模型、窗口、并发和题目版本，不是当前默认配置。