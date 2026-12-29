#!/usr/bin/env python3
"""ProgramBench 单场：起任务容器 → 让 agent 从零重建程序 → 收代码库打成 submission.tar.gz。

    python eval/programbench/run.py --task rs__jplot.2a54bcc --agent cc
    python eval/programbench/run.py --task rs__jplot.2a54bcc --agent dsh --timeout 7200
    python eval/programbench/run.py --task rs__jplot.2a54bcc --agent cc --dry-run   # 只打印非敏感执行配置

三个 agent 里 cc 和 dsh 都能在容器里直接当命令行工具跑；reman 是 HTTP 服务形态，要走
`eval/terminal-bench/reman_agent.py` 那套「起服务 + 建成员 + 发消息」的流程。

任务容器使用内部网络和按主机名放行的代理，见 README.md。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE.parent))
from launch import dsh_input, dsh_patch, dsh_usage, settings
BUILD = HERE.parents[1] / "eval" / ".cache" / "build"
RUNS = HERE.parent / "evidence" / "programbench"

NET = "pb-net"
PROXY = "pb-proxy"
PROXY_PORT = 3128
NODE_IMAGE = 'node:24'
DEFAULT_GATEWAY = 'http://host.docker.internal:3425'
MODEL = "auto/deepseek-v4.1-flash"     # Claude Code 发给网关的完整模型名（路由组）
REASONING = "max"

# 三家窗口都 1M。输出上限不设：cc 不传 CLAUDE_CODE_MAX_OUTPUT_TOKENS；reman 不写 maxOutputTokens；
# dsh 不写模型条目的 maxTokens → 走它自己的默认（llm-deepseek 的 connection.maxTokens = 256000，每次请求带 max_tokens=256000）。
# 这时 dsh 的压缩点 = min(1M×0.8, 1M−256000−65536) = 727,040（约 69%）；reman 是窗口 0.7 = 734,003；cc 是 80% = 838,861。
DEFAULT_WINDOW = 1_048_576


@dataclass
class Timing:
	# 启动/安装和日志/作品收集都在 agent 区间之外。判分由 eval.py 单独计时。
	start: float
	agent_start: float = 0
	agent_end: float = 0
	outcome: str = 'unknown'

	def finish(self, run_dir: Path, outcome: str) -> None:
		self.agent_end = time.monotonic()
		self.outcome = outcome
		write_json(run_dir / 'agent-timing.json', self.phases())

	def phases(self, end: float | None = None) -> dict:
		return {
			'source': 'monotonic', 'outcome': self.outcome,
			'prepare_seconds': round(self.agent_start - self.start, 3),
			'agent_seconds': round(self.agent_end - self.agent_start, 3),
			'collect_seconds': round(end - self.agent_end, 3) if end is not None else None,
		}

# 已提供原文题面和镜像名称的实例，不等同于正式成绩清单。
TASKS = {
	"rs__jplot.2a54bcc": "programbench/rs_1776_jplot.2a54bcc:task_cleanroom_v6",
	"go-critic__go-critic.9aea378": "programbench/go-critic_1776_go-critic.9aea378:task_cleanroom_v6",
	"typst__typst.88356d0": "programbench/typst_1776_typst.88356d0:task_cleanroom_v6",
	"google__brotli.b3dc9cc": "programbench/google_1776_brotli.b3dc9cc:task_cleanroom_v6",
	"gromacs__gromacs.665ea4c": "programbench/gromacs_1776_gromacs.665ea4c:task_cleanroom_v6",
	"tstack__lnav.ee34494": "programbench/tstack_1776_lnav.ee34494:task_cleanroom_v6",
}

# 日志要能长期留着，回显命令时把密钥换成占位符。
SECRET = re.compile(r"sk-[A-Za-z0-9]{16,}")


def printable(command: list[str]) -> str:
	"""回显用的命令行：密钥、令牌换成占位符。"""
	def mask(part: str) -> str:
		name, sep, _ = part.partition("=")
		if sep and name.endswith(("_API_KEY", "_TOKEN", "_SECRET")):
			return f"{name}=<redacted>"
		return SECRET.sub("sk-<redacted>", part)

	return " ".join(shlex.quote(mask(part)) for part in command)


def sh(command: list[str], *, env=None) -> str:
	print('$ ' + printable(command), flush=True)
	done = subprocess.run(command, text=True, capture_output=True, env=env)
	if done.returncode:
		raise RuntimeError(f'命令失败（{done.returncode}）：{printable(command)}')
	return done.stdout or ''


def ensure_network() -> None:
	listed = sh(['docker', 'network', 'ls', '--format', '{{.Name}}'])
	if NET not in listed.split():
		sh(['docker', 'network', 'create', '--internal', NET])
	if sh(['docker', 'network', 'inspect', '--format', '{{.Internal}}', NET]).strip() != 'true':
		raise RuntimeError('pb-net 不是内网，拒绝运行')


def gateway_url() -> str:
	# 代理仅限制主机名，不支持携带账号、查询参数或路径的接入地址。
	address = os.environ.get('PB_GATEWAY', DEFAULT_GATEWAY).rstrip('/')
	try:
		url = urlsplit(address)
		if (url.scheme not in ('http', 'https') or not url.hostname or url.username is not None or url.port == 0
				or not re.fullmatch(r'[A-Za-z0-9.-]+(?::[0-9]+)?', url.netloc) or url.path or url.query or url.fragment):
			raise ValueError
	except ValueError:
		raise SystemExit('PB_GATEWAY 须为不含凭据、路径或参数的 http(s)://主机[:端口]')
	return address


def ensure_proxy(gateway: str) -> None:
	"""复用共享代理；不因并行启动或配置不符而删除别的试次正在用的容器。"""
	allowed = urlsplit(gateway).hostname
	names = sh(['docker', 'ps', '-a', '--format', '{{.Names}}']).split()
	if PROXY not in names:
		sh([
			'docker', 'run', '-d', '--name', PROXY, '--network', 'bridge', '--restart', 'unless-stopped',
			'-v', f"{HERE / 'proxy.mjs'}:/proxy.mjs:ro",
			'-e', f'PORT={PROXY_PORT}', '-e', f'ALLOW={allowed}', NODE_IMAGE, 'node', '/proxy.mjs',
		])
	info = json.loads(sh(['docker', 'inspect', PROXY]))[0]
	if not info['State']['Running'] or f'ALLOW={allowed}' not in info['Config']['Env']:
		raise RuntimeError('共享代理未运行或白名单不符，请先检查，不自动重建')
	if NET not in info['NetworkSettings']['Networks']:
		sh(['docker', 'network', 'connect', NET, PROXY])


def agent_env(agent: str, params: dict) -> list[str]:
	"""按 agent 给出窗口 / 输出上限 / 压缩百分比，还有连模型要用的地址和 key。"""
	# 只给 docker run 子进程传入环境：docker 用 -e NAME（不带值）从环境里取。
	# 写成 -e NAME=值 的话，命令行会连同日志、进程列表一起把明文带出去。
	if agent == "cc":
		# Claude Code 使用网关的 Anthropic 兼容协议。
		env = [
			"-e", f"CLAUDE_CODE_MAX_CONTEXT_TOKENS={params['context']}",
			"-e", f"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE={params['compact_pct']}",
			"-e", f"ANTHROPIC_BASE_URL={params['gateway']}",
			"-e", "ANTHROPIC_API_KEY",
			"-e", f"ANTHROPIC_MODEL={params['model']}",
			"-e", f"CLAUDE_CODE_EFFORT_LEVEL={params['reasoning']}",
		]
		if params.get("max_output"):
			env += ["-e", f"CLAUDE_CODE_MAX_OUTPUT_TOKENS={params['max_output']}"]
		return env
	if agent == "dsh":
		return [
			"-e", f"DSH_EVAL_CONTEXT_WINDOW={params['context']}",
			*(["-e", f"DSH_EVAL_MAX_TOKENS={params['max_output']}"] if params['max_output'] else []),
			"-e", "DEEPSEEK_API_KEY",
			"-e", f"DEEPSEEK_BASE_URL={params['gateway']}",
		]
	if agent == "reman":
		return [
			# 运行时用的是 Node 的 fetch，它默认不看 HTTP(S)_PROXY；打开这个才会走容器里的白名单代理。
			"-e", "NODE_USE_ENV_PROXY=1",
		]
	return []


# 这些目录挂到宿主的运行目录上：数据直接落持久盘，容器删了也不丢（不靠 docker cp 兜底）。
PERSIST = {
	"reman": ("/opt/reman/data", "reman-data"),
	"dsh": ("/root/.dsh/sessions", "dsh-sessions"),
	"cc": ("/home/agent/.claude/projects", "cc-projects"),
}


def start_container(name: str, image: str, agent: str, params: dict, run_dir: Path, key: str) -> None:
	secret = {'cc': 'ANTHROPIC_API_KEY', 'dsh': 'DEEPSEEK_API_KEY'}.get(agent)
	env = {**os.environ, secret: key} if secret else None
	remote, local = PERSIST[agent]
	mounted = run_dir / local
	mounted.mkdir(parents=True, exist_ok=True)
	if agent != "reman":
		# dsh / cc 的目录归镜像里的用户，宿主目录要放开写权限，否则容器里的进程写不进来。
		os.chmod(mounted, 0o777)
	sh([
		"docker", "run", "-d", "--init", "--name", name, "--network", NET,
		"--label", f"reman.programbench.run={run_dir.name}",
		"--cpus", "4", "--memory", "8g",
		"--entrypoint", "/bin/sh", "-w", "/workspace",
		"-v", f"{mounted}:{remote}",
		"-e", f"HTTP_PROXY=http://{PROXY}:{PROXY_PORT}",
		"-e", f"HTTPS_PROXY=http://{PROXY}:{PROXY_PORT}",
		"-e", f"http_proxy=http://{PROXY}:{PROXY_PORT}",
		"-e", f"https_proxy=http://{PROXY}:{PROXY_PORT}",
		"-e", "NO_PROXY=localhost,127.0.0.1",
		*agent_env(agent, params),
		image, "-c", "sleep infinity",
	], env=env)


def api_key() -> str:
	key = os.environ.get('PB_API_KEY') or os.environ.get('DEEPSEEK_API_KEY')
	if not key:
		raise SystemExit('请显式设置 PB_API_KEY 或 DEEPSEEK_API_KEY')
	return key


def exec_in(name: str, command: str, *, timeout: int | None = None,
		run_as: str | None = None, env: dict[str, str] | None = None, check: bool = True) -> subprocess.CompletedProcess:
	as_user = ["-u", run_as] if run_as else []
	extra: list[str] = []
	for key, value in (env or {}).items():
		extra += ["-e", f"{key}={value}"]
	print(f"$ docker exec {name} {shlex.quote(command[:120])}", flush=True)
	done = subprocess.run(["docker", "exec", *as_user, *extra, name, "sh", "-lc", command], text=True,
		capture_output=True, timeout=timeout)
	if check and done.returncode:
		raise RuntimeError(f'容器准备或收集命令失败（{done.returncode}）')
	return done


def run_cli(name: str, run: str, timeout: int, run_dir: Path, timing: Timing, **options) -> str:
	command = f"timeout -k 15 -s TERM {timeout} sh -lc {shlex.quote(run)}"
	timing.agent_start = time.monotonic()
	done = exec_in(name, command, check=False, **options)
	timing.finish(run_dir, 'timeout' if done.returncode == 124 else 'failed' if done.returncode else 'done')
	log = (done.stdout or '') + (done.stderr or '')
	(run_dir / 'agent.log').write_text(log, encoding='utf-8')
	return log


def bootstrap_cc(name: str, prompt_file: Path, run_dir: Path, params: dict, timing: Timing) -> dict:
	"""Claude Code：传离线包（原生二进制），用 -p 一口气跑到完。"""
	bundle = BUILD / "claude-bundle.tar.gz"
	sh(["docker", "cp", str(bundle), f"{name}:/tmp/claude-bundle.tar.gz"])
	sh(["docker", "cp", str(prompt_file), f"{name}:/tmp/prompt.txt"])
	# Claude Code 拒绝在 root 下跑 --dangerously-skip-permissions，所以以镜像里的 agent 用户跑：
	# 解包仍然用 root，然后交给 agent（连同 HOME、git 身份一起准备好）。
	install = (
		"mkdir -p /opt/claude && tar -xzf /tmp/claude-bundle.tar.gz -C /opt/claude && "
		# tar 里的文件权限可能是 644：a+rX 只给已经可执行的文件补 x，所以 bin 下面要显式 a+rx。
		"chmod -R a+rX /opt/claude && chmod -R a+rx /opt/claude/bin && "
		"ln -sf /opt/claude/bin/claude /usr/local/bin/claude && "
		"mkdir -p /home/agent && chown agent /home/agent && "
		"git config --system --add safe.directory /workspace && "
		"claude --version"
	)
	exec_in(name, install)
	# 任务要求提交改动，先给 agent 用户配好 git 身份。
	exec_in(
		name,
		"git config --global user.name 'Claude Code' && git config --global user.email 'cc@example.invalid'",
		run_as="agent", env={"HOME": "/home/agent"},
	)
	# -p 一次性跑完；权限全放开（容器是一次性的，题目本身要求它自由改文件）。
	# 必须显式给 --model：不给的话 cc 会按自己的默认模型去连 api.anthropic.com（白名单里没有，直接被拦）。
	run = (
		"cd /workspace && claude -p \"$(cat /tmp/prompt.txt)\" --model " + shlex.quote(params['model']) + " "
		f"--effort {params['reasoning']} "
		"--dangerously-skip-permissions --output-format stream-json --verbose"
	)
	log = run_cli(name, run, params['timeout'], run_dir, timing, run_as='agent', env={'HOME': '/home/agent'})
	# cc 自己的会话记录：用量和「上下文什么时候断崖」都从这里算，留在运行目录里。
	exec_in(name, "cat /home/agent/.claude/projects/-workspace/*.jsonl > /tmp/cc-transcript.jsonl 2>/dev/null || true",
		run_as="root")
	subprocess.run(["docker", "cp", f"{name}:/tmp/cc-transcript.jsonl", str(run_dir / "cc-transcript.jsonl")],
		capture_output=True)
	return parse_cc_usage(log)


def parse_cc_usage(log: str) -> dict:
	"""只认整场 result，不把超时前最后一次 assistant 的用量当合计。"""
	usage = {"input": None, "cacheRead": None, "output": None}
	for line in log.splitlines():
		line = line.strip()
		if not line.startswith("{"):
			continue
		try:
			event = json.loads(line)
		except json.JSONDecodeError:
			continue
		if not isinstance(event, dict):  # 有些行解析出来是字符串/数组，不是事件
			continue
		found = event.get('usage')
		if isinstance(found, dict) and event.get('type') == 'result':
			usage = {'input': found.get('input_tokens'), 'cacheRead': found.get('cache_read_input_tokens'),
				'output': found.get('output_tokens')}
	return usage


def bootstrap_dsh(name: str, prompt_file: Path, run_dir: Path, params: dict, timing: Timing) -> dict:
	"""模型目录和默认模型共用一份计划。"""
	bundle = BUILD / 'dsh-bundle.tar.gz'
	sh(['docker', 'cp', str(bundle), f'{name}:/tmp/dsh-bundle.tar.gz'])
	sh(['docker', 'cp', str(prompt_file), f'{name}:/tmp/prompt.txt'])
	model = params['model'].split('/', 1)[1]
	patch = dsh_patch(model, params['context'], params['max_output'], params['reasoning'])
	# dsh 以 root 跑，而 /workspace 属于镜像里的 agent：不放开 safe.directory 的话 git 会说 dubious ownership。
	install = (
		"set -e && git config --global --add safe.directory '*' && "
		"mkdir -p /opt/dsh && tar -xzf /tmp/dsh-bundle.tar.gz -C /opt/dsh && "
		f"printf '%s' {shlex.quote(patch)} > /opt/dsh/patch.yml && "
		"/opt/dsh/node/bin/node /opt/dsh/app/node_modules/@deepseek-ai/dsh/lib/bin.js --version"
	)
	exec_in(name, install)
	# 只验证字段，不打印可能包含服务配置的 dump。
	check = exec_in(name, 'DSH_HOME=/root/.dsh /opt/dsh/node/bin/node '
		'/opt/dsh/app/node_modules/@deepseek-ai/dsh/lib/bin.js --profile headless --patch /opt/dsh/patch.yml --dump-config')
	expected = {'model': model, 'contextWindow': params['context'], 'reasoningEffort': params['reasoning']}
	if params['max_output'] is not None:
		expected['maxTokens'] = params['max_output']
	for field, value in expected.items():
		if not re.search(rf'''(?m)^\s*{field}:\s*['"]?{re.escape(str(value))}['"]?\s*$''', check.stdout):
			raise RuntimeError(f'dsh 未确认配置字段：{field}')
	run = (
		"cd /workspace && DSH_HOME=/root/.dsh /opt/dsh/node/bin/node "
		"/opt/dsh/app/node_modules/@deepseek-ai/dsh/lib/bin.js "
		"--profile headless --patch /opt/dsh/patch.yml "
		"--permission-mode danger-full-access --json - < /tmp/prompt.txt"
	)
	log = run_cli(name, run, params['timeout'], run_dir, timing)
	return parse_dsh_usage(log)


def parse_dsh_usage(log: str) -> dict:
	u = dsh_usage(log.splitlines())
	return dict(input=dsh_input(u, include_cache=False), cacheRead=u['cacheReadTokens'], output=u['outputTokens'])


REMAN_NODE = "/opt/reman/node/bin/node"
REMAN_APP = "/opt/reman/app"
REMAN_DATA = "/opt/reman/data"
REMAN_PROBE = "/opt/reman/probe.mjs"
REMAN_LOG = "/opt/reman/runtime.log"
REMAN_PORT = "6100"
# 成员能用的工具：容器里没有浏览器，不装；manage_group 装上（和 Claude Code / dsh 的子智能体对齐）：
# 成员被授权自主协作、有 manage-members 技能，可以自己建子成员、用群聊。
REMAN_TOOLS = [
	"shell", "files", "terminal", "view_image", "custom:pdf",
	"search_history", "manage_reminders", "manage_group", "run_tool_script",
]
REMAN_WAIT_TIMEOUT_MS = 60_000
REMAN_READY_TIMEOUT_SEC = 90.0


def reman_probe(name: str, *args: object, timeout: float = 120) -> dict:
	"""在容器里跑 probe.mjs（和 Harbor 适配器用的是同一份），返回它打印的 JSON。"""
	done = subprocess.run(
		["docker", "exec", name, REMAN_NODE, REMAN_PROBE, *[str(arg) for arg in args]],
		text=True, capture_output=True, timeout=timeout,
	)
	lines = [line for line in (done.stdout or "").strip().splitlines() if line.startswith("{")]
	if not lines:
		raise RuntimeError(f"probe {args[0]} 没输出：{(done.stderr or done.stdout or '').strip()[-400:]}")
	return json.loads(lines[-1])


def wait_for_members(name: str, ai_id: str, deadline: float) -> str:
	# 主、子成员共享同一个截止时间。每次长轮询之前重新计算剩余时间。
	def probe(action, *args):
		remaining = deadline - time.monotonic()
		if remaining <= 0:
			raise TimeoutError
		if action == 'wait':
			args = (*args, 0, min(REMAN_WAIT_TIMEOUT_MS, max(1, int(remaining * 1000))))
		result = reman_probe(name, action, *args, timeout=min(remaining, 90))
		if time.monotonic() >= deadline:
			raise TimeoutError
		if not result.get('ok'):
			raise RuntimeError(f'probe {action} 失败')
		return result

	try:
		while True:
			probe('approve', 'run')
			work = probe('wait', ai_id)
			if work.get('stopReason'):
				return work['stopReason']
			if work.get('quiescent'):
				busy = probe('busy', ai_id).get('busy') or []
				if not busy:
					return 'done'
				probe('wait', busy[0])
	except (TimeoutError, subprocess.TimeoutExpired):
		if time.monotonic() < deadline:
			raise
		return 'timeout'


def bootstrap_reman(name: str, prompt_file: Path, run_dir: Path, params: dict, timing: Timing, key: str) -> dict:
	bundle = BUILD / 'reman-bundle.tar.gz'
	provider, model = params['model'].split('/', 1)
	context, max_tokens = params['context'], params['max_output']
	models = {
		"defaultModel": {"provider": provider, "model": model},
		"providers": [{
			"id": provider,
			"name": provider,
			"baseUrl": params["gateway"],
			"apiKey": key,
			"models": [{
				"model": model,
				"displayName": model,
				# 这个值决定压缩时机：运行时的触发点是窗口的 0.7；max_tokens 为空时不写 maxOutputTokens（不设上限）。
				"contextWindow": context,
				**({"maxOutputTokens": max_tokens} if max_tokens else {}),
				"vision": True,
			}],
		}],
	}
	# 先解包、再往 /opt/reman 下拷东西：目录不存在时 docker cp 会直接失败。
	sh(["docker", "cp", str(bundle), f"{name}:/tmp/reman-bundle.tar.gz"])
	exec_in(name, (
		"set -e && mkdir -p /opt/reman " + REMAN_DATA + " && "
		"tar -xzf /tmp/reman-bundle.tar.gz -C /opt/reman && chmod +x " + REMAN_NODE + " && "
		"chmod -R a+rwX /opt/reman"
	))
	sh(["docker", "cp", str(HERE.parent / "terminal-bench" / "container" / "probe.mjs"), f"{name}:{REMAN_PROBE}"])
	sh(["docker", "cp", str(prompt_file), f"{name}:/opt/reman/instruction.txt"])
	# 通过 stdin 传入，不给宿主临时目录或命令行留下明文副本。
	subprocess.run(['docker', 'exec', '-i', name, 'sh', '-c', f'umask 077; cat > {REMAN_DATA}/models.json'],
		input=json.dumps(models).encode(), check=True)
	exec_in(name, f"set -e && touch {REMAN_LOG} && chmod a+rw {REMAN_LOG} && ls /opt/reman")
	# 无人值守：启动时带 REMAN_AUTO_APPROVE=1（工具策略已在 probe init 里全设 allow，受保护的调用也直接执行）。
	exec_in(name, (
		f"set -e; cd {REMAN_APP}; REMAN_AUTO_APPROVE=1 nohup {REMAN_NODE} --disable-warning=ExperimentalWarning "
		f"src/main.ts --data-dir {REMAN_DATA} --port {REMAN_PORT} > {REMAN_LOG} 2>&1 </dev/null & echo $! > /opt/reman/runtime.pid"
	))

	started = time.monotonic()
	while time.monotonic() - started < REMAN_READY_TIMEOUT_SEC:
		try:
			if reman_probe(name, "state", timeout=30).get("ok"):
				print(f"运行时起来了（{time.monotonic() - started:.0f} 秒）", flush=True)
				break
		except (RuntimeError, subprocess.TimeoutExpired):
			pass
		time.sleep(1.0)
	else:
		raise RuntimeError('运行时启动超时，请在本地检查容器日志（可能含访问令牌）')

	init = reman_probe(name, "init", provider, model, json.dumps(REMAN_TOOLS), "/workspace", params['reasoning'])
	if not init.get("ok"):
		raise RuntimeError(f"建成员失败：{init.get('error')}")
	ai_id = init["aiId"]
	print(f"成员 {ai_id}，工作目录 /workspace", flush=True)

	timing.agent_start = time.monotonic()
	sent = reman_probe(name, 'send', ai_id, '/opt/reman/instruction.txt', timeout=min(params['timeout'], 60))
	if not sent.get('ok'):
		raise RuntimeError('发题面失败')
	outcome = wait_for_members(name, ai_id, timing.agent_start + params['timeout'])
	timing.finish(run_dir, outcome)
	elapsed = timing.agent_end - timing.agent_start
	usage = reman_probe(name, 'usage', timeout=60).get('usage') or {}
	# 只停止本次启动的运行时，确认停机后才打包工作区。
	stop = exec_in(name, 'pid=$(cat /opt/reman/runtime.pid) || exit 1; '
		'case "$pid" in ""|*[!0-9]*|0|1) exit 1;; esac; '
		'kill -TERM "$pid" || exit 1; for i in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || exit 0; sleep 0.5; done; exit 1',
		timeout=25, check=False)
	if stop.returncode:
		raise RuntimeError('评测运行时未确认停止，不能收集仍在变化的作品')
	(run_dir / "agent.log").write_text(
		json.dumps({"outcome": outcome, "seconds": round(elapsed, 1), "usage": usage}, ensure_ascii=False, indent="\t"),
		encoding="utf-8",
	)
	# 运行时的 inputTokens 是**含缓存命中**的整个提示词长度，要减掉 cachedTokens 才是未命中的部分。
	total_input = usage.get('inputTokens')
	cached = usage.get('cachedTokens')
	return {
		'input': total_input - cached if total_input is not None and cached is not None else None,
		'cacheRead': cached, 'output': usage.get('outputTokens'),
	}


# 每场必须带出来的证据：容器删掉就没有第二次机会。
ARTIFACTS = [
	("/opt/reman/data", "reman-data"),		# 运行时的数据库、时间线、成员定义：压缩次数和每步上下文都从这里数
	("/opt/reman/runtime.log", "runtime.log"),
	("/root/.dsh/sessions", "dsh-sessions"),	# dsh 的会话记录（jsonl.zstd）
	("/home/agent/.claude/projects", "cc-projects"),	# cc 的会话记录
]


def collect(name: str, run_dir: Path, task: str, agent: str) -> Path:
	"""把 /workspace 打成 submission.tar.gz（不带参考程序和 .git）。

	programbench 的判分要求 <运行目录>/<实例 id>/submission.tar.gz 这种结构，所以按实例 id 放。
	"""
	archive = run_dir / task / "submission.tar.gz"
	archive.parent.mkdir(parents=True, exist_ok=True)
	pack = (
		"cd /workspace && tar -czf /tmp/submission.tar.gz "
		"--exclude=./executable --exclude=./.git --exclude=./submission.tar.gz . && "
		"ls -l /tmp/submission.tar.gz"
	)
	exec_in(name, pack)
	sh(["docker", "cp", f"{name}:/tmp/submission.tar.gz", str(archive)])
	# 证据要落盘：容器删掉，里面的对话记录就永远没了（踩过一次）。
	# reman 的对话全在运行时的数据库里；cc / dsh 的 stdout 已经由 bootstrap 写进 agent.log。
	mounted_remote = PERSIST[agent][0] if agent in PERSIST else None
	for remote, local in ARTIFACTS:
		if remote == mounted_remote:
			print(f"{local} 挂在宿主上，不用再拷", flush=True)
			continue
		try:
			sh(["docker", "cp", f"{name}:{remote}", str(run_dir / local)])
		except (RuntimeError, subprocess.CalledProcessError):
			print(f"（没拷到 {remote}，跳过）", flush=True)
	return archive


def scrub_secrets(run_dir: Path) -> None:
	"""运行目录里不能留 API key：reman 的数据目录里有一份 models.json（明文的）。"""
	models = run_dir / "reman-data" / "models.json"
	if not models.exists():
		return
	try:
		data = json.loads(models.read_text(encoding="utf-8"))
	except (OSError, json.JSONDecodeError):
		return
	for provider in data.get("providers", []):
		if isinstance(provider, dict) and provider.get("apiKey"):
			provider["apiKey"] = "（已抹掉）"
	models.write_text(json.dumps(data, ensure_ascii=False, indent="\t"), encoding="utf-8")
	print("已抹掉 reman-data/models.json 里的 API key", flush=True)


def finish_run(raw_dir: str) -> int:
	"""补收尾：agent 已经跑完、包装器却半路崩了（或终端掉了）时，用现成的证据补齐收尾。

	只做 bootstrap 之后那几步——按 agent.log 重算用量、抽 submission.tar.gz、写 run.json、停容器。
	agent 的过程不做任何改动，所以这不是重跑，是把已经产生的证据收全。
	"""
	run_dir = Path(raw_dir).resolve()
	if not run_dir.is_dir():
		raise SystemExit(f"没有这个运行目录：{run_dir}")
	name_dir = run_dir.name
	agent = next((a for a in ("reman", "cc", "dsh") if f"-{a}-" in name_dir), None)
	if agent in (None, "reman"):
		raise SystemExit(f"只支持 cc / dsh 的补收尾（reman 的用量在运行时数据库里，要另算）：{name_dir}")
	task = name_dir.split(f"-{agent}-", 1)[1]
	if task not in TASKS:
		raise SystemExit(f"题目不在 TASKS 表里：{task}")
	if (run_dir / 'run.json').exists() or (run_dir / task / 'submission.tar.gz').exists():
		raise SystemExit('已有成绩或作品，拒绝覆盖')
	launch = run_dir / 'launch.json'
	meta = json.loads(launch.read_text(encoding='utf-8')) if launch.exists() else {}
	container = f"pb-{agent}-{task.split('.')[0]}".replace('__', '-')
	if launch.exists():
		if (meta.get('task'), meta.get('agent'), meta.get('container')) != (task, agent, f'pb-{name_dir}'):
			raise SystemExit('启动记录和目录不符')
		container = meta['container']
	log_file = run_dir / "agent.log"
	if not log_file.exists():
		raise SystemExit(f"缺 agent.log，没法补：{log_file}")
	log = log_file.read_text(encoding="utf-8", errors="ignore")
	usage = parse_cc_usage(log) if agent == "cc" else parse_dsh_usage(log)

	prompt_file = run_dir / 'prompt.txt'
	stamp = prompt_file.stat().st_mtime if prompt_file.exists() else None
	elapsed = log_file.stat().st_mtime - stamp if stamp is not None else None
	if elapsed is not None and elapsed < 0:
		elapsed = None
	clock = run_dir / 'agent-timing.json'
	timing = json.loads(clock.read_text(encoding='utf-8')) if clock.exists() else {'source': 'unknown', 'agent_seconds': None}
	if not launch.exists():
		meta = dict(task=task, agent=agent, container=container, image=None, started=None,
			model=None, context=None, reasoning=None, max_output=None, timeout=None)
	# 同一旧容器名可能被不同场次复用，不能仅凭 agent 和题名停止它。
	info = json.loads(sh(['docker', 'inspect', container]))[0]
	remote, local = PERSIST[agent]
	mounts = [m for m in info.get('Mounts', []) if m.get('Destination') == remote and m.get('Type') == 'bind']
	source = mounts[0]['Source'] if len(mounts) == 1 else ''
	if os.name == 'nt':
		# Docker Desktop 可能返回 Linux VM 内的盘符映射，而不是原始的 X:/...。
		source = re.sub(r'^/(?:run/desktop/mnt/host|host_mnt)/([a-zA-Z])/', r'\1:/', source)
	if not source or Path(source) != run_dir / local:
		raise SystemExit('挂载目录与本次试次不符，拒绝收尾')
	# 新版异常退出会停止但保留容器。仅恢复本场带标记的 sleep 容器以便取作品，不重跑 agent。
	if launch.exists():
		config = info['Config']
		if ((config.get('Labels') or {}).get('reman.programbench.run') != name_dir
				or config.get('Entrypoint') != ['/bin/sh'] or config.get('Cmd') != ['-c', 'sleep infinity']):
			raise SystemExit('容器不是本场启动的保留容器')
		if not info['State']['Running']:
			sh(['docker', 'start', container])
	try:
		archive = collect(container, run_dir, task, agent)
	finally:
		sh(['docker', 'stop', container])
	meta.update(elapsed_seconds=round(elapsed) if elapsed is not None else None, elapsed_source='estimated_prompt_to_log' if elapsed is not None else 'unknown',
		timing=timing, usage=usage, submission=str(archive), dry_run=False, finished_late=True)
	write_json(run_dir / 'run.json', meta)
	print(f"补收尾完成，估算总时长 {meta['elapsed_seconds']} 秒，agent 实测 {timing['agent_seconds']} 秒")
	return 0


def write_json(path: Path, value: dict) -> None:
	with path.open('x', encoding='utf-8') as stream:
		json.dump(value, stream, ensure_ascii=False, indent=2)


def main(argv=None) -> int:
	parser = argparse.ArgumentParser(description="ProgramBench 单场运行", allow_abbrev=False)
	parser.add_argument("--task", choices=sorted(TASKS), help="实例名（见 TASKS.md）")
	parser.add_argument("--agent", choices=["cc", "dsh", "reman"])
	parser.add_argument('--timeout', default=7200, help='agent 最长运行秒数，默认 7200')
	parser.add_argument('--context', default=DEFAULT_WINDOW, help='三家窗口默认 1048576')
	parser.add_argument('--reasoning', '--effort', default=REASONING, help='三家思考强度，默认 max')
	parser.add_argument('--max-output', '--max-output-tokens', help='输出上限；默认不额外设置')
	parser.add_argument('--model', default=MODEL, help='本机路由组/模型，默认 auto/deepseek-v4.1-flash')
	parser.add_argument("--rm-container", action="store_true", help="跑完直接删容器（默认只停不删）")
	parser.add_argument("--prune", action="store_true", help="清理已停止的 pb-* 容器，然后退出")
	parser.add_argument("--dry-run", action="store_true", help="只打印非敏感配置，不访问凭据、Docker 或运行目录")
	parser.add_argument("--finish", help="给一个已跑完但没收尾的运行目录，补写 run.json、抽 submission、停容器")
	args = parser.parse_args(argv)
	if args.dry_run and (args.finish is not None or args.prune or args.rm_container):
		parser.error('--dry-run 不能与收尾或删除操作混用')
	if args.finish is not None or args.prune:
		if args.agent or args.task or args.rm_container or (args.finish is not None and args.prune):
			parser.error('收尾、清理和运行是互斥的操作')
	if args.finish is not None:
		if not args.finish:
			parser.error('收尾目录不能为空')
		return finish_run(args.finish)
	if args.prune:
		listed = sh(['docker', 'ps', '-a', '--filter', 'status=exited', '--format', '{{.Names}}']).splitlines()
		stopped = [name for name in listed if re.fullmatch(r'pb-(?:\d{4}-\d{4}-)?(?:reman|dsh|cc)-[\w.-]+', name)]
		for container in stopped:
			sh(["docker", "rm", container])
		print(f"清理了 {len(stopped)} 个已停止的容器：{'、'.join(stopped) or '无'}")
		print("（pb-proxy 一直留着，它是白名单代理）")
		return 0
	if not args.task or not args.agent:
		parser.error("要么给 --task 和 --agent，要么用 --prune")

	try:
		params = settings(args.agent, args.model, args.context, args.max_output, args.reasoning, args.timeout)
	except ValueError as error:
		parser.error(str(error))
	gateway = gateway_url()
	image = TASKS[args.task]
	client_model = params['model'] if args.agent == 'cc' else params['model'].split('/', 1)[1]
	meta = dict(task=args.task, agent=args.agent, image=image, **params, client_model=client_model, dry_run=args.dry_run)
	print(json.dumps(meta, ensure_ascii=False), flush=True)
	if args.dry_run:
		return 0

	official = HERE / 'prompts' / f'{args.task}.md'
	bundle = BUILD / (('claude' if args.agent == 'cc' else args.agent) + '-bundle.tar.gz')
	if not official.is_file() or not bundle.is_file():
		raise SystemExit('缺少官方题面或对应离线包')
	stamp = datetime.now().strftime('%m%d-%H%M')
	run_dir = RUNS / f'{stamp}-{args.agent}-{args.task}'
	name = 'pb-' + run_dir.name
	if run_dir.exists():
		raise SystemExit('同名试次已存在，拒绝复用或覆盖')
	params['gateway'] = gateway
	key = api_key()
	run_dir.mkdir(parents=True, exist_ok=False)
	prompt_file = run_dir / 'prompt.txt'
	prompt_file.write_bytes(official.read_bytes())
	meta.update(started=datetime.now().astimezone().isoformat(timespec='seconds'), container=name)
	write_json(run_dir / 'launch.json', meta)
	timing = Timing(time.monotonic())
	ensure_network()
	ensure_proxy(params['gateway'])
	if subprocess.run(['docker', 'image', 'inspect', image], capture_output=True).returncode != 0:
		sh(['docker', 'pull', image])
	start_container(name, image, args.agent, params, run_dir, key)
	try:
		if args.agent == 'reman':
			usage = bootstrap_reman(name, prompt_file, run_dir, params, timing, key)
		else:
			bootstrap = bootstrap_cc if args.agent == 'cc' else bootstrap_dsh
			usage = bootstrap(name, prompt_file, run_dir, params, timing)
		archive = collect(name, run_dir, args.task, args.agent)
		end = time.monotonic()
		if args.agent == 'reman' and not (run_dir / 'reman-data' / 'runtime.sqlite').is_file():
			raise RuntimeError('缺少 reman 评测库，不能登记成绩')
		if not archive or not archive.is_file() or not (run_dir / 'agent.log').is_file():
			raise RuntimeError('缺少作品或 agent.log，不能登记成绩')
		meta.update(elapsed_seconds=round(end - timing.start), elapsed_source='prepare_to_collection',
			timing=timing.phases(end), usage=usage, submission=str(archive))
		write_json(run_dir / 'run.json', meta)
		print(f"运行目录 {run_dir}，分段计时 {meta['timing']}，用量 {usage}", flush=True)
	finally:
		try:
			sh(['docker', 'stop', name])
		finally:
			if args.agent == 'reman':
				scrub_secrets(run_dir)
	if timing.outcome not in ('done', 'timeout'):
		return 1
	if args.rm_container:
		sh(['docker', 'rm', name])
	return 0


if __name__ == "__main__":
	sys.exit(main())
