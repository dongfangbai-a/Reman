# ProgramBench 历史实验笔记

> 保存当时的操作与排错记录。文中的“现在”、环境、命令、阈值和后续打算都指当时，不是当前操作步骤。现行入口见 [README.md](README.md)，正式成绩见 [BENCHMARKS.md](../../BENCHMARKS.md)。

## 本次测试过程中犯过的失误（汇总）

只留现在仍然适用的，按发生顺序；已经写进代码、不会再犯的平台坑在最后一句话里汇总。

1. **删容器删早了**：reman 第一次跑完，`run.py` 直接 `docker rm`，而当时 `collect()` 只拷了 submission、
   没拷数据目录，`runtime.sqlite` 永久丢失。现在：证据目录挂载到宿主，跑完只 `docker stop` 不删。
2. **题面被我自己改写**：早期 PB 的题面是我把官方英文翻成中文、还压掉了 `<RULES>`，整批结果作废。
   现在：题面逐字节复制 `prompts/<题>.md`（官方 `instruction.md`），`run.py` 里不准再出现手写题面。
3. **失败或空跑留下空运行目录**：`run.py` 先建运行目录、写 `prompt.txt`，再去处理镜像；镜像拉不到就抛错，
   留下只有 `prompt.txt` 的空目录（2026-11-14 就留下过 3 个）。现在：镜像在本地就跳过 pull；真失败了要顺手清掉空目录。
4. **判分脚本的路径被切了两遍**：`eval.py` 先 `os.chdir(HERE)` 再 `Path(arg).resolve()`，相对路径被拼成
   `eval/programbench/eval/evidence/programbench/…`，报「没有 submission.tar.gz」。现在：先 resolve 再 chdir。
5. **报数把用例状态搞错**：`eval.json` 里失败的状态值叫 `failure`（不是 `failed`），我没核对就当成跳过，
   把 50 条失败报成「0 失败」。现在：报数一律按 `test_results` 的 `status` 分组，并核对
   `passed + failure + skipped` 等于用例总数。
6. **关终端把正式运行杀了（同一个错误犯了两次）**：两次都是为腾终端名额关掉了承载 `run.py` 的终端，
   监督进程被杀、收尾中断（数据没丢，靠的是挂载）。现在的规则：**跑正式场期间只关已确认空闲的终端**，
   关之前核对终端里跑的是什么。
7. **改代码后没跑一遍就上正式场**：给 `collect()` 加「已挂载的目录不再拷」时用了不存在的变量，
   跑完在收尾时抛 `NameError`：submission 已拷出、`run.json` 没写、判分没跑，只能手工补。
   改动后先跑一次 dry-run 或小样本，把整条收尾路径跑通再上正式数据。
8. **题面当成了成员私聊发**：`probe.mjs` 早期建一个叫「用户」的真人成员、用 `POST /v1/messages`
   以它的身份私聊发题面。成员看到的是「来源说明：来自成员 用户」的私聊，与「用户直接对你说的话」
   在运行时里是两条通路（时间线 kind 分别是 `message` 与 `user_input`），行为不同，还白占了一个成员名。
   现在：只建 AI 成员，题面走 `POST /v1/members/<aiId>/timeline`。
9. **解析 cc 输出时崩在收尾环节**：`typst` 那场 agent 39 分钟正常收工，包装器解析用量时把
   `event["message"]` 当成对象调 `.get()`，而它实际是字符串 → `AttributeError`，结果没写
   `run.json`、没抽 submission、容器也没停（表现为 CPU 0% 但容器还在）。现在：cc/dsh 的解析都
   先判 `isinstance(..., dict)`，并且新增 `run.py --finish <场次>` 用现成证据补收尾。

10. **判分前没确认宿主代理还在**（2026-11-15，`typst` 复测第一回判出 0 分）：判分容器装
   `pytest-rerunfailures` 要走宿主机 7898 的转发（`PROGRAMBENCH_CONTAINER_PROXY=http://host.docker.internal:7898`），
   跑判分时那个进程已经不在了（`netstat` 查不到 7898，旧本地转发脚本大概是随运行时重启
   一起退出的）。结果 10 个测试分支全部 `results_read_failed`、总分 0，看上去像模型崩了，实际是装依赖失败。
   现在：**判分前先 `netstat -ano | grep :7898` 确认转发在听，起不来就检查当时的本地代理**；
   判出 0 分时先看 `typst__*.eval.json` 里 `install_rerunfailures` 那一步的 `returncode`，别直接当成模型结果。

11. **排查用的容器起来忘了停**（2026-11-15，`typst` 复测判分失败后排查）：为了确认 submission 能不能编译，
    我对已经停掉的 `pb-reman-typst-typst` 执行了 `docker start` 跑 `compile.sh`，查完只接着判分，忘了停回去，
    它空转了一阵，用户先发现的。现在：为了排查而启动的容器，查完当场 `docker stop`，并在收尾时用
    `docker ps` 核一遍「在跑的应该只有当前那一场和 pb-proxy」。

早期批次另踩过一批平台坑：dsh 的 `--patch` 顶层必须是数组、
把 `--dump-config` 当子命令用、离线包过期与权限、`docker cp` 顺序、reman 不认 `HTTPS_PROXY`、
cc 不能以 root 跑、cc 必须显式 `--model`、白名单代理被客户端 reset 打崩、判分链四处 Windows/网络补丁、
`MSYS_NO_PATHCONV`、`models.json` 多写一份明文 key。这些都已在代码里修好，不再逐条记。

共同根源：先把东西跑起来、再回头补验证；删除、清理这类不可逆动作没有先确认。
当时规定的顺序：先验证链路（dry-run + 小样本冒烟）→ 再跑正式场 → 证据先落盘并自检 → 报给用户 → 用户点头才清理。
