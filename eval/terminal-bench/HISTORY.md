# Terminal-Bench 历史实验笔记

> 保存当时的选题、观察与排错记录。文中的“现在”、环境、命令、阈值和后续打算都指当时，不是当前操作步骤。现行入口见 [README.md](README.md)，正式成绩见 [BENCHMARKS.md](../../BENCHMARKS.md)。

## 选题

候选池是 25 道（见 [TASKS.md](TASKS.md)：90 分钟内能跑完、不需要 GPU、Opus 5 做对过）。
从里面先取 **Opus 5 + Claude Code 5 次全部做对**的。5/5 只能说明**这道题对 Opus 5 来说不难**，
选它们是因为有稳定的上限参照：连强模型都能稳定做对的题，判分链路和镜像环境不会成为变量，
真跑不好就说明模型或 agent 的能力不足。候选池里这样的题一共 **8 道**：

| 题目 | 领域 / 类型 | 考察什么 | 专家 | Opus+CC 用时 | Opus 通过 | 本次 |
|---|---|---|---|---|---|---|
| `embedding-drift-monitor` | ML/Inference（编程：修实现） | 修 embedding 漂移监控（KS/PSI/MMD、去抖） | 5h | 41m | 5/5 | **选** |
| `risk-scorer-replay` | ML/Evaluation（编程：数据对账） | 风控评分离线一致性报告，和线上逐格对齐 | 4h | 36m | 5/5 | **选** |
| `mp-checkpoint-consolidation` | ML/Inference（编程：二进制格式） | 合并 Megatron MoE checkpoint | 6h | 51m | 5/5 | **选** |
| `vpp-loss-divergence` | ML/Training（编程：调训练） | 修分布式训练 loss 轨迹偏离 | 2h | 40m | 5/5 | 加测候选：要起多卡训练环境，环境风险高 |
| `coq-block-bound` | Science/Math（逻辑：形式化证明） | 在 Coq 里证明一个组合数学定理 | 16h | 46m | 5/5 | 加测候选：最考验逻辑，早前因断网失败过，要先确认代理 |
| `layout-config-recreation2` | Media/Design（编程：前端布局） | 从设计稿反推页面布局 | 2h | 68m | 5/5 | 加测候选：单场偏长 |
| `hof-topology-interpenetration` | Science/Chemistry（领域分析） | 晶体 CIF 的拓扑与互穿程度分析 | 8h | 46m | 5/5 | 不选：偏领域科学计算，离「编程/逻辑」远 |
| `sound-change-cascade` | Science/Linguistics（逻辑推理） | 反推语言音变的规则序列 | 4h | 55m | 5/5 | 不选：逻辑强但没有代码产物，判分偏结果 |

另有 4 道 5/5 在候选池之外（`cad-model`、`freecad-platform-drawing`、`freecad-spring-clip`、
`satb-audio-transcription`）：镜像 5 GB 级、要 GUI/CAD/音频工具链，属于「重环境」，
不代表通用 agent 能力，不选。

**本轮选前 3 道**（表里标「选」的）。理由：

- 都是「读代码 → 算数据 → 写产物」的编程题，逻辑链条长，但不需要 GPU、不需要多卡、不依赖 GUI；
- 三道覆盖三种形态：**改算法实现**（embedding）、**做数据对账**（risk）、**处理二进制格式**（mp-checkpoint），
  不会只测到同一类能力；
- 单场 36–51 分钟（Opus+CC 基线），三家各跑一次约 3 小时，串行一天能跑完。

下次扩样本，按加测候选的顺序加：先 `coq-block-bound`（补一个「纯逻辑」维度），再 `layout-config-recreation2`。

## 压缩观察
- **dsh 在 20 万 token 就压缩的原因**（2026-11-12 查清，不是窗口没生效）：512K 确实生效了
  （否则阈值会是 727k），但 dsh 的 deepseek 适配器默认每次给输出预留 256k token
  （`DEFAULT_MAX_TOKENS = 256e3`），压缩插件再留 64k 头部空间，两者一减：
  524288 − 256000 − 65536 = **202,752**，这才是它真正的消息预算；实测第一次压缩就发生在 202,869。
  reman 的口径不同：估算超过窗口的 **0.7**（512K 窗口下约 367k）才压缩。两边压缩时机不一样，本轮按「各家压缩时机不同不用管」处理。

## 本次测试过程中犯过的失误（汇总）

按发生顺序，只记事实和后果，现在的做法写在该条后面。

1. **容器权限反复失败**：reman 的 risk-scorer-replay 那场 15 秒就 failed，因为 /app 只有 root 能写、运行时以别的用户跑。
   同类问题此前已出现过几次。现在统一走 access.py 的 relax_command + probe_command：开跑前用**实际跑 agent 的用户**试写探针文件，
   写不进去直接报错，不用等跑到一半才失败。
2. **适配器日志目录写错**：日志写到 agent/agent/，Harbor 取日志报 FileNotFoundError。改为写 agent/ 下。
3. **dsh 用量口径算错**：把缓存命中当成未命中，第一场 embedding 数据作废重跑。现在 n_input_tokens = input + cacheRead + cacheWrite。
4. **早期并发不统一**：试次跑过 2 并发、3 并发（各家 config.json 里 n_concurrent_trials 不一样），docker 下变量不一致、
   结果不可比。跑过的那 9 场一律 1 并发串行；加测那批改成同题 3 家并行，并加时钟漂移判挂起（见 [EXTRA.md](EXTRA.md)）。
5. **后台任务结果裁剪多写了一层**：加了 clipForTask，实际是死代码（工具结果已经裁过一次）。已回滚，只留一条测试和一句说明。
6. **离线包首次缺 yaml**：node_modules 没重装，包里少了 yaml，运行时才报模块找不到。现在按 package-lock.json 的
   sha256 与 node_modules/.lock-hash 比对，依赖变了必须重装。
7. **装 dsh 污染仓库**：在仓库根目录 npm install，把 @deepseek-ai/dsh 写进了 package.json 和 package-lock.json，事后清理。
   改为 npm install --prefix eval/.cache/build/dsh。
8. **文档把 reman 的压缩点写错**：写成窗口的 0.8，实际是 0.7（512K 窗口下是 367k 不是 419k）。已改。
9. **.gitignore 没跟上目录重构**：旧规则只写 eval/jobs 等，移动后匹配不到，几千个数据文件被 git 追踪。已补规则。
10. **题面当成了成员私聊发**：`container/probe.mjs` 早期建一个叫「用户」的真人成员，再用 `POST /v1/messages`
    以它的身份私聊发题面。成员看到的是「来源说明：来自成员 用户」的私聊；「用户直接对你说的话」是另一条通路
    （时间线 kind 是 `user_input`，不带来源说明），两者行为不同，还白占了一个成员名。
    现在：只建 AI 成员，题面走 `POST /v1/members/<aiId>/timeline`。
11. **重构后脚本路径没改全**：一度还在用旧路径，跑批用错目录。现在脚本统一用 eval/terminal-bench/ 前缀，过渡期加了转发脚本。
12. **失败原因分析误判**：先以为失败场次改用了 terminal 工具，扫过 timeline 后确认全部用 shell，真正差异是写法
    （写文件少、shell 调用多）。结论改了。
13. **reman 的 risk 场首次启动就失败**：`/app` 只有 root 可写、运行时以别的用户跑，15 秒就 failed。那一场没跑起来、没有结果，不算一次试次；修好权限后重新跑了一场，RESULTS.md 表里用的是那一场。

加测（shadow-relay + react-lead-form，3 家并行、压缩点统一到 350K）的方案见 [EXTRA.md](EXTRA.md)。

## 当时的本机限制

- **要 GPU 的题**（3 道：`jax-speedrun-gpu`、`fp8-rmsnorm-gemm`、`math-eval-grader`）：本机没 GPU。

MCP 和多容器都已经跑通（`medical-claims-processing` 是 11 道多容器题里唯一带 MCP 的，
适配器把任务给的 `http://…/sse` 改写成 `/mcp` 写进 `mcp.json`）。哪些题适合跑、为什么剔除，见 [TASKS.md](TASKS.md)。
