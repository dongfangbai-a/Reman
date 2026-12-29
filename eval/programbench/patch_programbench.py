#!/usr/bin/env python3
"""仅用于旧版 ProgramBench 的 Windows 文件句柄和可选代理兼容。

默认只检查。--apply 仅在虚拟环境中使用；不移除或缩短官方判分的超时保护。
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

PLUGIN_OLD = "\n".join([
	'                with tempfile.NamedTemporaryFile(mode="w", suffix=".py") as plugin:',
	'                    plugin.write(PYTEST_TIMEOUT_RETRY_PLUGIN_SOURCE)',
	'                    plugin.flush()',
	'                    env.copy_in(Path(plugin.name), PYTEST_TIMEOUT_RETRY_PLUGIN_PATH)',
	'',
])

PLUGIN_NEW = "\n".join([
	'                # Windows 上 docker cp 读不了还开着的临时文件：写完先关掉，复制完再删。',
	'                plugin = tempfile.NamedTemporaryFile(mode="w", suffix=".py", delete=False)',
	'                try:',
	'                    plugin.write(PYTEST_TIMEOUT_RETRY_PLUGIN_SOURCE)',
	'                    plugin.close()',
	'                    env.copy_in(Path(plugin.name), PYTEST_TIMEOUT_RETRY_PLUGIN_PATH)',
	'                finally:',
	'                    try:',
	'                        Path(plugin.name).unlink()',
	'                    except OSError:',
	'                        pass',
	'',
])

MKSTEMP_OLD = '        host_tmp = Path(tempfile.mkstemp(suffix=Path(container_path).suffix or ".out")[1])'

MKSTEMP_NEW = "\n".join([
	'        # mkstemp 的 fd 不关，Windows 上这个文件一直算「被占用」，最后 unlink 会 WinError 32。',
	'        fd, host_tmp_name = tempfile.mkstemp(suffix=Path(container_path).suffix or ".out")',
	'        import os as _os  # eval.py 顶部没有 import os',
	'        _os.close(fd)',
	'        host_tmp = Path(host_tmp_name)',
])

PROXY_OLD = "\n".join([
	'        addopts = "--max-worker-restart=4"',
	'        env = {"PYTEST_ADDOPTS": addopts}',
])

PROXY_NEW = "\n".join([
	'        addopts = "--max-worker-restart=4"',
	'        env = {"PYTEST_ADDOPTS": addopts}',
	'        # 有外网时用它：PROGRAMBENCH_CONTAINER_PROXY=http://host.docker.internal:7898',
	'        _proxy = __import__("os").environ.get("PROGRAMBENCH_CONTAINER_PROXY")',
	'        if _proxy:',
	'            env["HTTP_PROXY"] = env["HTTPS_PROXY"] = env["http_proxy"] = env["https_proxy"] = _proxy',
	'            env["NO_PROXY"] = "localhost,127.0.0.1,::1"',
])

PATCHES: list[tuple[str, str, str]] = [
	("临时文件还开着就 docker cp", PLUGIN_OLD, PLUGIN_NEW),
	("mkstemp 的 fd 没关", MKSTEMP_OLD, MKSTEMP_NEW),
	("评测容器没有代理", PROXY_OLD, PROXY_NEW),
]


def find_eval_module() -> Path:
	try:
		import programbench.eval.eval as module  # noqa: PLC0415 - 要在运行时定位安装位置
	except ImportError:
		raise SystemExit("没装 programbench：请在独立虚拟环境安装 programbench")
	return Path(module.__file__)


def main(argv=None) -> int:
	parser = argparse.ArgumentParser(description='检查旧版 ProgramBench 的 Windows 兼容补丁', allow_abbrev=False)
	mode = parser.add_mutually_exclusive_group()
	mode.add_argument('--check', action='store_true', help='只检查（默认）')
	mode.add_argument('--apply', action='store_true', help='修改当前独立虚拟环境里的兼容版本')
	args = parser.parse_args(argv)
	path = find_eval_module()
	text = path.read_text(encoding="utf-8")
	if 's/--timeout=' in text or 's/--timeout-method=' in text:
		raise SystemExit('检测到旧版去除判分超时的改动，请用干净的独立环境重新安装官方 CLI')
	pending = [(name, old, new) for name, old, new in PATCHES if new not in text]
	if not pending:
		print(f"补丁都在：{path}")
		return 0
	if not args.apply:
		print(f"还有 {len(pending)} 处没打：" + "、".join(name for name, _, _ in pending))
		return 1

	if sys.prefix == sys.base_prefix or not path.resolve().is_relative_to(Path(sys.prefix).resolve()):
		raise SystemExit('拒绝修改非当前独立虚拟环境里的文件')
	missing = [name for name, old, _ in pending if text.count(old) != 1]
	if missing:
		print(f"找不到要改的代码（programbench 可能改版了）：{'、'.join(missing)}", file=sys.stderr)
		return 1

	for _, old, new in pending:
		text = text.replace(old, new, 1)
	compile(text, str(path), 'exec')
	path.write_text(text, encoding="utf-8")
	print(f"打好补丁（{len(pending)} 处）：" + "、".join(name for name, _, _ in pending))
	return 0


if __name__ == "__main__":
	sys.exit(main())
