# ProgramBench：在容器内重建程序

[返回评测入口](../README.md) · [官方项目](https://github.com/facebookresearch/programbench) · [选题记录](TASKS.md) · [历史成绩](RESULTS.md) · [排错笔记](HISTORY.md)

Agent 根据编译好的二进制和文档重写程序，官方 CLI 编译提交物并运行行为测试。**运行与判分是两步**。仅复核已登记成绩请看[批次核验](../README.md#按批次核验)，无需执行提交物或安装 ProgramBench。

## 怎么跑

从仓库根目录执行，Python 3.11+。先预演：

```bash
python eval/programbench/run.py --task rs__jplot.2a54bcc --agent reman --dry-run \
  --context 524288 --max-output 65536 --reasoning high --timeout 7200
python eval/programbench/eval.py example-run --dry-run
```

预演只检查参数，既不创建现场，也不访问凭据、容器、题面、离线包或判分 CLI。`--dry-run` 不与 `--finish`、`--prune`、`--rm-container` 混用。`--help` 列出当前支持的题目；[prompts/](prompts/) 中的题面按字节复制，不翻译、不另加提示。

| 参数 | 默认与约定 |
|---|---|
| `--agent` | 必填：`reman`、`cc` 或 `dsh`。 |
| `--model` | 默认 `auto/deepseek-v4.1-flash`。按本基准的网关约定，CC 发送完整路由组/模型名，Reman 与 dsh 发送去掉前缀后的 ID。`client_model` 是配置值，不是实际路由证明。 |
| `--context` | 三家均默认 1048576。CC 使用环境变量，dsh 使用模型目录，Reman 写入 `contextWindow`。 |
| `--max-output` | 默认 `none`，不额外设置；显式上限必须小于窗口。省略时引擎仍可有默认值，例如当前 dsh 的 256000。 |
| `--reasoning` / `--effort` | 默认 `max`。三家共同支持 `low`、`high`、`max`；CC、Reman 另支持 `medium`、`xhigh`，dsh 另支持 `off`。 |
| `--timeout` | 运行阶段默认 7200 秒，主成员与协作者共享截止时间；判分脚本的独立上限默认 21600 秒。 |

## 准备与执行

1. 准备 Docker Linux 容器及相应 [agent 离线包](../README.md#准备离线包)。每个任务容器默认 4 CPU、8 GiB 内存。允许工具自动执行，只在隔离机器上跑可信任务。
2. 需要一个支持所选客户端协议和模型标识的网关。`PB_GATEWAY` 为容器可达的 `http(s)://主机[:端口]`，默认 `http://host.docker.internal:3425`；不含凭据、路径及查询参数。脚本不提供网关。通过进程环境显式设置专用 `PB_API_KEY` 或 `DEEPSEEK_API_KEY`，不要将密钥写入题面或脚本。
3. 核对模型、费用和网络后，去掉运行命令的 `--dry-run`，实际执行可能付费。输出目录为 `eval/evidence/programbench/<月日-时分>-<agent>-<题目>/`，不得复用。容器默认停止但保留，不会自动删除同名旧试次。
4. 在独立虚拟环境中安装官方 `programbench`，确认 `programbench` 在 `PATH`。判分容器可能需要联网安装 pytest 依赖，网络要求不同于 agent 阶段。仅对新运行目录判分：

```bash
# 将变量替换为本次新运行的实际目录，不要使用历史原件或恢复出的核验记录
python eval/programbench/eval.py "$RUN_DIR"
# 只列活动目录的本地运行记录，不是正式批次统计
python eval/programbench/eval.py --all
```

[run.py](run.py) 创建或检查 `pb-net` 内网，任务只接入内网。[pb-proxy](proxy.mjs) 同时接入内网与 bridge，按网关主机名设置白名单（也允许其子域，不限制端口）。该策略不保证只能访问某一个端口或 API；共享代理配置不匹配时拒绝自动重建。不要在网关主机暴露其他敏感服务。

## 判分与兼容性

[eval.py](eval.py) 使用 `programbench eval`。每场只接受一份逐用例 `.eval.json`，按全部 `test_results` 计数，重名用例不合并，`failure`、`skipped` 都不算通过。全部通过才算解出。官方 CLI 摘要可能剔除 `ignored` 用例，不能混用。判分命令失败、超时或无有效判分不能直接算零分。已有判分材料时拒绝覆盖；重判请另备只含原始提交物和未判分元数据的新目录。

优先使用未修改的官方 CLI。仅旧版本遇到 Windows 临时文件句柄或代理问题时，才考虑 [兼容工具](patch_programbench.py)：

```bash
python eval/programbench/patch_programbench.py --check
```

默认只检查。`--apply` 会修改当前独立虚拟环境的第三方文件，限已核对源码且需要兼容时使用；可能注入 `PROGRAMBENCH_CONTAINER_PROXY`。不要移除官方 pytest 超时保护。检测到旧版去除超时的补丁时请重新创建干净环境。判分环境有改动时须单独记录，不应假定与原版等价。

## 证据与补收尾

- `launch.json`：启动配置、容器名、模型 ID；`prompt.txt`：原始题面。
- `agent-timing.json`：收集前的阶段计时与结束原因；`agent.log`：客户端输出或 Reman 结束摘要。
- 按 agent 挂载 `reman-data/`、`cc-projects/` 或 `dsh-sessions/`。原始现场和容器可能含凭据、数据及代码，不公开分发。
- `<任务>/submission.tar.gz` 是提交物，`<任务>/<任务>.eval.json` 是判分，`run.json` 保存参数、用量、计时和判分摘要。正式批次使用 [价格快照](../batches.json)，上下文分析见[单场诊断](../README.md#单场诊断)。

仅对 **CC / dsh 已收工且缺少收尾** 的现场使用 `python eval/programbench/run.py --finish "$RUN_DIR"`。脚本核对挂载；如需恢复新版已停止的容器，还要核对场次标记和空闲启动命令。它不重跑 agent，不覆盖已有 `run.json` 或提交作品。`--prune` 与 `--rm-container` 都有删除效果，不是收尾的必要步骤。

## 用时怎么算的

新试次使用单调时钟，分为 `timing.prepare_seconds`（网络、容器、安装等）、`timing.agent_seconds`（CC/dsh 的命令执行，或 Reman 发题至结束）、`timing.collect_seconds`（用量、日志、收集作品）。`elapsed_seconds` 保留准备到收集的总用时；`eval.elapsed_seconds` 仅统计判分，不计入总用时。

正式历史成绩仍取原有 `elapsed_seconds`，不等于纯 agent 用时。`--finish` 沿用启动与计时快照，只有题面和日志时间有效时才估算总时长并标记 `estimated_prompt_to_log`；缺失配置或执行时长留 `null`，不回填当前默认值。
