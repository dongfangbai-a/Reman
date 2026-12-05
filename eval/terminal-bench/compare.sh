#!/usr/bin/env bash
# 比 reman / Claude Code / DeepSeek Harness：同一道题、同一个模型、同样的窗口设置，各跑一次。
#
#   ./eval/compare.sh -a reman -i embedding-drift-monitor
#   ./eval/compare.sh -a cc    -i risk-scorer-replay -t 10800
#   ./eval/compare.sh -a dsh   -i mp-checkpoint-consolidation
#
# 单个进程只跑一个 agent、一道题、一个并发（-n 1）。要比三家，就并行起三个进程（见 EXTRA.md）。
# 换模型：-m provider/model（只对 reman 生效，默认 deepseek/deepseek-flash）。
# 口径：输出上限和思考强度三家统一（65536、high），窗口按各家压缩策略倒推（见下面 WINDOW 那几行）。
set -euo pipefail
# 脚本在 eval/terminal-bench/，工作目录回到仓库根。
cd "$(dirname "$0")/../.."

HARBOR=./eval/.cache/tools/bin/harbor.exe
# 数据集默认用带缓存的那份；需要改任务配置（比如出网白名单）时用 DATASET=... 指到改过的副本。
DATASET=${DATASET:-eval/.cache/datasets/terminal-bench}
AGENT=""
TASKS=()
TASK_NAMES=()
# 单场上限。任务本身给的 agent 超时是 8 小时，这里收紧成 3 小时。
TIMEOUT_SEC=${REMAN_EVAL_TIMEOUT_SEC:-10800}
TASK_AGENT_TIMEOUT_SEC=28800
EFFORT=${EFFORT:-high}
# 模型：provider/model。provider 只是本地标识（会进证据：result.json 的 model_name、member.json、models.json），
# 换网关时照实写，别沿用 deepseek；斜杠后那段才是真正发给供应商的模型 ID。
MODEL=${MODEL:-deepseek/deepseek-flash}
# 口径：三家的窗口各不一样，但「压缩触发点」都落在 35 万 token 附近——比长程能力时这才是同一个起点。
#   reman 在窗口的 0.7 处压缩          → 500,000 × 0.7 = 350,000
#   dsh  在「窗口 − 输出预留 − 64k」处压缩 → 480,000 − 65,536 − 65,536 = 348,928
#   cc   用 AUTOCOMPACT_PCT_OVERRIDE 指定 → 440,000 × 80% = 352,000
# 给了 -c/--context 时三家都用这个值（老口径，只留作对照）。
CONTEXT_WINDOW=${CONTEXT_WINDOW:-}
REMAN_WINDOW=${REMAN_WINDOW:-500000}
DSH_WINDOW=${DSH_WINDOW:-480000}
CC_WINDOW=${CC_WINDOW:-440000}
CC_COMPACT_PCT=${CC_COMPACT_PCT:-80}
# cc 的供应商端点：默认 DeepSeek 官方 Anthropic 端点；换成自建/本地网关时改这三个。
# CC_MODEL 里斜杠前那段只是本地标识（会进证据的 model_name），斜杠后是发给供应商的模型 ID。
CC_BASE_URL=${CC_BASE_URL:-https://api.deepseek.com/anthropic}
# 子 agent（Agent/Task 工具）开关：设成 0 即禁止 spawn（Claude Code 原生环境变量）。
CC_MAX_CONCURRENT_SUBAGENTS=${CC_MAX_CONCURRENT_SUBAGENTS:-}
CC_MAX_SUBAGENT_DEPTH=${CC_MAX_SUBAGENT_DEPTH:-}
# 直接禁用工具（逗号分隔，传给 claude --disallowedTools）；用于关掉子 agent 相关工具。
CC_DISALLOWED_TOOLS=${CC_DISALLOWED_TOOLS:-}
CC_MODEL=${CC_MODEL:-anthropic/deepseek-flash}
CC_API_KEY=${CC_API_KEY:-}
# 一次回复最多多少 token：模型单次能想 384K，不限制的话一份输出就能把窗口撑爆。
# 输出上限：给它赋空值（MAX_OUTPUT_TOKENS=）就是「不额外设置」，跟第一批那 9 场一样；
# 给了值才往容器里传 MAX_OUTPUT_TOKENS / *_EVAL_MAX_TOKENS。
MAX_OUTPUT_TOKENS=${MAX_OUTPUT_TOKENS-65536}
STAMP="${STAMP:-}"
# 容器访问宿主机代理用的地址（Clash 只监听 127.0.0.1，靠 proxy-relay 转出来）。
CONTAINER_PROXY=${CONTAINER_PROXY:-http://host.docker.internal:7898}
EXTRA=()
# 数据目录挂到宿主机（可选）：LIVE_DATA_DIR=/某个宿主目录 时把容器的 /opt/reman/data 绑上去，
# 这样原始数据直接落在宿主，不靠收尾 cp；配合 --no-delete，容器也留着。
MOUNTS=()
if [ -n "${LIVE_DATA_DIR:-}" ]; then
	case "$LIVE_DATA_DIR" in
		/*|[A-Za-z]:[/\\]*) live_dir="$LIVE_DATA_DIR" ;;
		*) live_dir="$PWD/$LIVE_DATA_DIR" ;;
	esac
	mkdir -p "$live_dir"
	MOUNTS=(--mounts "[{\"type\":\"bind\",\"source\":\"$(cygpath -m "$live_dir")\",\"target\":\"/opt/reman/data\"}]")
fi

while [ $# -gt 0 ]; do
	case "$1" in
		-a|--agent) AGENT="$2"; shift 2 ;;
		-i|--include) TASKS+=(-i "$2"); TASK_NAMES+=("$2"); shift 2 ;;
		-t|--timeout) TIMEOUT_SEC="$2"; shift 2 ;;
		-e|--effort) EFFORT="$2"; shift 2 ;;
		-c|--context) CONTEXT_WINDOW="$2"; shift 2 ;;
		-m|--model) MODEL="$2"; shift 2 ;;
		*) EXTRA+=("$1"); shift ;;
	esac
done

# job 名带上任务名：同时跑不同题不会撞目录（同一题重跑靠时间戳区分）。要在解析完参数之后才算。
STAMP=${STAMP:-$(date +%m%d-%H%M)-$(printf '%s' "${TASK_NAMES[*]:-}" | tr ' ' ',')}

if [ -z "$AGENT" ]; then echo "要指定 -a reman|cc|dsh"; exit 1; fi
# 老口径：-c 指定了就用同一个窗口。
if [ -n "$CONTEXT_WINDOW" ]; then
	REMAN_WINDOW=$CONTEXT_WINDOW; DSH_WINDOW=$CONTEXT_WINDOW; CC_WINDOW=$CONTEXT_WINDOW
fi
if [ ${#TASKS[@]} -eq 0 ]; then echo "要指定题目：-i <glob>（可重复）"; exit 1; fi

if [ -z "${DEEPSEEK_API_KEY:-}" ]; then
	KEY_DIR="$LOCALAPPDATA/Reman"
	DEEPSEEK_API_KEY=$(node eval/decrypt-key.mjs "$KEY_DIR" deepseek)
	export DEEPSEEK_API_KEY
fi

# 适配器在 eval/terminal-bench/ 下。
export PYTHONPATH=eval/terminal-bench
export REMAN_EVAL_TIMEOUT_SEC="$TIMEOUT_SEC"
export REMAN_EVAL_REASONING="$EFFORT"
export REMAN_EVAL_CONTEXT_WINDOW="$REMAN_WINDOW"
if [ -n "$MAX_OUTPUT_TOKENS" ]; then
	export REMAN_EVAL_MAX_OUTPUT_TOKENS="$MAX_OUTPUT_TOKENS"
fi
# 提示词语言：不写时用运行时默认（英文）；写 zh 或 en 时适配器会把 prompt.json 放进容器的数据目录。
export REMAN_EVAL_PROMPT_LANG="${REMAN_EVAL_PROMPT_LANG:-}"
OUT_PROMPT=()
if [ -n "$REMAN_EVAL_PROMPT_LANG" ]; then
	OUT_PROMPT=(--ae "REMAN_EVAL_PROMPT_LANG=$REMAN_EVAL_PROMPT_LANG")
fi
export DSH_EVAL_TIMEOUT_SEC="$TIMEOUT_SEC"
export DSH_EVAL_REASONING="$EFFORT"
export DSH_EVAL_CONTEXT_WINDOW="$DSH_WINDOW"
if [ -n "$MAX_OUTPUT_TOKENS" ]; then
	export DSH_EVAL_MAX_TOKENS="$MAX_OUTPUT_TOKENS"
fi
# 传给容器的 --ae 参数：空了就整个不要（harness 会用各家自己的默认值）
OUT_REMAN=(); OUT_DSH=(); OUT_CC=()
if [ -n "$MAX_OUTPUT_TOKENS" ]; then
	OUT_REMAN=(--ae "REMAN_EVAL_MAX_OUTPUT_TOKENS=$MAX_OUTPUT_TOKENS")
	OUT_DSH=(--ae "DSH_EVAL_MAX_TOKENS=$MAX_OUTPUT_TOKENS")
	OUT_CC=(--ae "CLAUDE_CODE_MAX_OUTPUT_TOKENS=$MAX_OUTPUT_TOKENS")
fi

echo "==> $AGENT：思考强度 $EFFORT，输出上限 ${MAX_OUTPUT_TOKENS:-不额外设置}，单场上限 ${TIMEOUT_SEC}s"
if [ "$AGENT" = "cc" ]; then echo "    cc 端点：$CC_BASE_URL | 模型：$CC_MODEL | 窗口：$CC_WINDOW（压缩 ${CC_COMPACT_PCT}%）| 子 agent 并发上限：${CC_MAX_CONCURRENT_SUBAGENTS:-默认} | 禁用工具：${CC_DISALLOWED_TOOLS:-无}"; fi
echo "    窗口：reman $REMAN_WINDOW / dsh $DSH_WINDOW / cc $CC_WINDOW（cc 压缩百分比 ${CC_COMPACT_PCT}%）"
echo "    提示词语言：${REMAN_EVAL_PROMPT_LANG:-默认（英文）}"

case "$AGENT" in
	reman)
		if [ ! -f eval/.cache/build/reman-bundle.tar.gz ]; then echo "还没有打包：先跑 node eval/terminal-bench/bundle.mjs"; exit 1; fi
		exec "$HARBOR" run \
			-p "$DATASET" "${TASKS[@]}" \
			-a reman_agent:RemanRuntimeAgent \
			-m "$MODEL" \
			--ae "REMAN_EVAL_TIMEOUT_SEC=$TIMEOUT_SEC" \
			--ae "REMAN_EVAL_REASONING=$EFFORT" \
			--ae "REMAN_EVAL_CONTEXT_WINDOW=$REMAN_WINDOW" \
			"${OUT_REMAN[@]}" \
			"${OUT_PROMPT[@]}" \
			-o eval/evidence/terminal-bench --job-name "reman-$STAMP" -n 1 -k 1 --yes --no-delete \
			"${MOUNTS[@]}" \
			"${EXTRA[@]}"
		;;
	cc)
		if [ ! -f eval/.cache/build/claude-bundle.tar.gz ]; then echo "还没有 Claude Code 离线包：先跑 node eval/terminal-bench/claude-bundle.mjs"; exit 1; fi
		# 容器里的 DNS 被宿主机的 Clash TUN 劫持成 198.18.x 假 IP，直连不通，要靠宿主机的转发代理。
		# 转发进程不随本脚本退出：别的试次可能正靠它连模型，关掉会把别人跑死。
		if ! (exec 3<>/dev/tcp/127.0.0.1/7898) 2>/dev/null; then
			nohup node eval/.cache/tools/proxy-relay.mjs >/dev/null 2>&1 &
			sleep 1
		fi
		ANTHROPIC_BASE_URL="$CC_BASE_URL" \
		ANTHROPIC_API_KEY="${CC_API_KEY:-$DEEPSEEK_API_KEY}" \
		exec "$HARBOR" run \
			-p "$DATASET" "${TASKS[@]}" \
			-a claude_code_npm:ClaudeCodeNpm \
			-m "$CC_MODEL" \
			${CC_DISALLOWED_TOOLS:+--ak "disallowed_tools=$CC_DISALLOWED_TOOLS"} \
			--effort "$EFFORT" \
			--agent-timeout-multiplier "$(awk "BEGIN{printf \"%.4f\", $TIMEOUT_SEC/$TASK_AGENT_TIMEOUT_SEC}")" \
			--ae "HTTP_PROXY=$CONTAINER_PROXY" \
			--ae "HTTPS_PROXY=$CONTAINER_PROXY" \
			--ae "NO_PROXY=localhost,127.0.0.1,::1,host.docker.internal" \
			--ae "CLAUDE_CODE_MAX_CONTEXT_TOKENS=$CC_WINDOW" \
			${CC_MAX_CONCURRENT_SUBAGENTS:+--ae "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=$CC_MAX_CONCURRENT_SUBAGENTS"} \
			${CC_MAX_SUBAGENT_DEPTH:+--ae "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=$CC_MAX_SUBAGENT_DEPTH"} \
			"${OUT_CC[@]}" \
			--ae "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=$CC_COMPACT_PCT" \
			--agent-setup-timeout-multiplier 3 \
			-o eval/evidence/terminal-bench --job-name "cc-$STAMP" -n 1 -k 1 --yes \
			"${EXTRA[@]}"
		;;
	dsh)
		if [ ! -f eval/.cache/build/dsh-bundle.tar.gz ]; then echo "还没有 dsh 离线包：先跑 node eval/terminal-bench/dsh-bundle.mjs"; exit 1; fi
		if ! (exec 3<>/dev/tcp/127.0.0.1/7898) 2>/dev/null; then
			nohup node eval/.cache/tools/proxy-relay.mjs >/dev/null 2>&1 &
			sleep 1
		fi
		exec "$HARBOR" run \
			-p "$DATASET" "${TASKS[@]}" \
			-a dsh_agent:DshHarnessAgent \
			-m deepseek/deepseek-flash \
			--agent-timeout-multiplier "$(awk "BEGIN{printf \"%.4f\", $TIMEOUT_SEC/$TASK_AGENT_TIMEOUT_SEC}")" \
			--ae "DSH_EVAL_TIMEOUT_SEC=$TIMEOUT_SEC" \
			--ae "DSH_EVAL_REASONING=$EFFORT" \
			--ae "DSH_EVAL_CONTEXT_WINDOW=$DSH_WINDOW" \
			"${OUT_DSH[@]}" \
			--ae "DSH_EVAL_PROXY=$CONTAINER_PROXY" \
			--agent-setup-timeout-multiplier 3 \
			-o eval/evidence/terminal-bench --job-name "dsh-$STAMP" -n 1 -k 1 --yes \
			"${EXTRA[@]}"
		;;
	*)
		echo "不认识的 agent：$AGENT（只能是 reman、cc、dsh）"
		exit 1
		;;
esac
