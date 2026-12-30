<p align="center">
  <img src="docs/logo.png" width="96" alt="Reman">
</p>

<h1 align="center">Reman</h1>

<p align="center">
  <a href="https://github.com/dongfangbai-a/Reman/actions/workflows/ci.yml"><img src="https://github.com/dongfangbai-a/Reman/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT"></a>
  <a href="https://github.com/dongfangbai-a/Reman/releases"><img src="https://img.shields.io/github/v/release/dongfangbai-a/Reman" alt="Release"></a>
</p>

<p align="center">
  <strong>直观高效的 AI 协作运行时</strong><br>
  AI 成员可以持续跟进项目，独立完成任务或分工协作。你可以随时查看进度、核对改动、接管终端。
</p>

<p align="center">
  <a href="https://github.com/dongfangbai-a/Reman/releases">下载桌面端</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#基准测试">基准测试</a> ·
  <a href="#项目概况">项目概况</a> ·
  <a href="CONFIG.md">配置参考</a>
</p>

## 界面

**成员工作台** · 沿时间线查看文件变更和测试结果，在右侧审批待执行的操作。

![成员工作台：执行记录、测试文件、审批与计划](docs/screenshots/members.webp)

**群聊协作** · 切换成员视角，对照群内讨论与个人工作记录。

![群聊视角：群内讨论与当前成员的执行记录](docs/screenshots/group-chat.webp)

## 基准测试

[FrontierHarness](https://frontierharness.org/) v1.1 共 62 道题，每题运行 4 次。Reman 使用 `DeepSeek-V4.1-Flash-1017`（思考强度 `max`），**每次任务均由单个 AI 成员独立执行**，无人工介入。

| 通过率 | 平均每次任务花费 | 平均每次任务用时 |
|:---:|:---:|:---:|
| **66.5%**（165 / 248） | **$0.131** | **11.1 分钟** |

费用按已记录的用量和 Baseten 公开单价折算。[测试条件与计价方式](BENCHMARKS.md#frontierharness-v11) · [逐场结果](eval/terminal-bench/RESULTS-frontier-harness-v1.1-deepseek-v4.1-flash.md)

下图以 FrontierHarness 同模型榜单为底图，白色箭头指向项目自行标注的实测结果。Reman 的用时低于原图横轴下限（25 分钟），标在左缘。

![花费对比：Reman 为 66.5% / $0.131](docs/frontier-harness-v1.1-reman.png)

![用时对比：Reman 为 66.5% / 11.1 分钟](docs/frontier-harness-v1.1-reman-speed.png)

## 快速开始

### Windows 桌面端

从 [Releases](https://github.com/dongfangbai-a/Reman/releases) 下载安装包（x64），无需另装 Node.js。全新实例预置[三名 AI 成员](NOTES.md#桌面端内置成员)。

### 从源码运行

需要 Git 和 Node.js 24 或更高版本。

```bash
git clone https://github.com/dongfangbai-a/Reman.git
cd Reman
npm install
npm run web:install
npm run web:build
npm start
```

在浏览器中打开终端输出的链接。源码启动不预置成员。

### 首次使用

1. 在「设置 → 模型」中添加兼容 [OpenAI Responses API](CONFIG.md#模型) 的供应商和模型，设置默认模型。
2. 选择已有的 AI 成员或新建成员。处理本地项目时，可指定项目目录。
3. 发送任务，在成员时间线中查看进度和结果。

> **请勿分享[访问令牌](SECURITY.md)或含令牌的链接。** 持有者可以用运行时所属系统账户的权限执行命令、读写文件。

[命令行启动 `reman start`](desktop/README.md#不打开桌面端启动运行时) · [端口与数据目录](CONFIG.md#启动与数据目录)

## 项目概况

Reman 是独立的 **AI Agent 运行时（Agent Harness）**。它直接连接模型服务，管理上下文、调度任务、执行工具，不依赖 Codex 或 Claude Code。

在相同模型下，提高单个成员的任务完成质量、降低总耗时和总费用，是 Reman 的首要目标。

### 持续工作的 AI 成员

从需求讨论到后续迭代，同一个 AI 成员可以持续负责一个项目。成员有独立的身份、上下文和长期记忆，可分别配置职责、模型、工作目录、工具和技能。任务结束后，讨论、决策和执行记录仍可追溯。

用户可以直接创建成员，也可以授权 AI 成员通过 [`sub_members`](CONFIG.md#下属成员) 创建和管理直属下属。下属不继承创建者的上下文和记忆。该工具默认关闭，分配模型需要用户单独授权。

### 多成员协作

真人与 AI 成员通过私聊和群聊分配任务、讨论方案、相互审查。用户可以限定 AI 成员之间的私聊范围。群消息会唤醒关注该群或被点名的 AI 成员。

成员间的交流还能补充彼此缺失的信息。例如，开发成员准备移除旧接口时，负责发布的成员可以根据部署记录指出哪些客户仍依赖该接口。

### 长期记忆与历史检索

当前上下文保留任务所需的信息。成员自行维护一份简短的长期记忆，记录稳定的偏好、约定和项目知识。详细的工作历史独立保存在本地。

成员可以用 `search_history` 按时间、关键词、对话或发送者，查找已移出上下文的消息、工具调用和执行结果。检索不依赖向量数据库或嵌入模型。

### 选择性上下文整理

上下文变长时，模型可以逐组取舍，无需重写整段历史。同一次回复中的工具调用与结果按组处理。以修复接口兼容性问题为例：

| 处理方式 | 整理后的上下文 |
|---|---|
| **保留** | 仍需核对的接口约定和复现步骤保留原文。 |
| **摘要** | 将多轮排查归纳为已排除的原因、验证方法和结论。 |
| **摘除** | 移出重复的构建日志和已经失效的临时信息。 |

摘要置于原文所在位置，标明时间范围，关键词经原文核验。**摘要和摘除都不会删除原始记录。**

运行时保护未读和近期内容，校验整理范围与压缩效果，并支持分段整理、[专用整理模型](NOTES.md#用专用模型整理上下文)和[缓存过期前整理](NOTES.md#缓存过期前整理)。

### 面向整个任务的效率优化

**Reman 优化的是完成任务的总成本。** 例如，保留失败测试的关键输出会增加下一次请求的输入，却可能省去重新运行测试、读取日志和定位错误的过程。

运行时主动提供必要的时间信息、内容编号和工具反馈，减少重复查询。相邻请求尽量保持相同的输入前缀，让支持提示词缓存的模型服务复用已有计算。

### 工具与能力扩展

常用工具直接提供给模型，低频工具通过 `more_tools` 按需加载说明和参数。对于批量操作，成员可以用 `run_tool_script` 组合多次工具调用，只把筛选后的结果带回上下文。脚本内的调用遵循与直接调用相同的审批规则。

成员可以通过[技能](CONFIG.md#技能)、[自定义工具](CONFIG.md#自定义工具)和 [MCP 服务器](CONFIG.md#mcp-服务器)扩展能力。网络搜索、图片生成和 PDF 处理是随附的自定义工具示例。GitHub 通知、飞书消息等[外部事件](CONFIG.md#外部事件)可按规则唤醒指定成员。

### 执行过程与人工接管

成员时间线记录模型回复、工具调用、文件修改、审批与上下文整理。工作台可查看下一次请求的上下文，也可[只读预览 Word、Excel 和 PowerPoint 文件](NOTES.md#工作台预览-office-文件)。在「设置 → 用量」中可按成员或模型查看 Token 用量和缓存命中率，比较模型输出速度。

`shell` 执行非交互命令，`terminal` 支持持续交互。遇到登录或人工确认时，用户可[接管终端](NOTES.md#终端接管)，完成操作后再交还给成员。

### 运行时架构

同一实例的所有成员共享一个 Node.js 运行时进程。Shell 命令、自定义工具、终端、浏览器和本地 MCP 服务器在独立进程中运行。

成员、技能和工具等配置以目录和文本文件组织，支持动态更新。消息、时间线和运行记录保存在 SQLite 中，附件和图片存放在本地文件系统。运行时按需构建当前上下文，无需在启动时加载全部历史。

在[多成员并发测试](DEVELOPMENT.md#多成员并发测试)中，单个实例通过本地模拟服务完成 500 次请求，最多同时处理 100 个流式请求，运行时进程峰值内存约为 1.2 GB。

## 交流

- QQ 群：1136460980
- 微信群：扫码加入（1 月 6 日前有效）

<img src="docs/screenshots/wechat-group.jpg" width="240" alt="Reman 微信交流群二维码">

## 文档

| 文档 | 内容 |
|---|---|
| [使用指南](NOTES.md) | 成员协作、上下文整理、工具与审批、终端接管 |
| [配置参考](CONFIG.md) | 数据目录、模型、成员、工具、MCP 与外部事件 |
| [Windows 桌面端](desktop/README.md#安装和运行) | 桌面端安装、`reman` 命令行与多实例管理 |
| [接口参考](API.md) | HTTP 接口、事件流与通知 |
| [开发指南](DEVELOPMENT.md) | 开发环境、测试、诊断与性能分析 |
| [基准测试](BENCHMARKS.md) | 评测条件、结果与复核方法 |
| [并行上下文设计复盘](PARALLEL_CONTEXT.md) | 早期实验的设计取舍与未解决的问题 |

## 许可

Reman 采用 [MIT 许可证](LICENSE)。[参与开发](CONTRIBUTING.md) · [报告安全问题](SECURITY.md#报告漏洞) · [第三方组件](THIRD_PARTY.md)
