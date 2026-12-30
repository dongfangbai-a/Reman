#!/usr/bin/env python3
"""判分：对 run.py 产出的目录跑 ProgramBench 官方评测，把结果收成一行表。

    python eval/programbench/eval.py <新运行目录>
    python eval/programbench/eval.py --all          # 把 evidence/programbench 下所有跑过的汇总成表

使用当前环境明确安装的 programbench CLI，不自动下载安装。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
RUNS = HERE.parent / "evidence" / "programbench"


def cli_command() -> list[str]:
	cli = shutil.which('programbench')
	if not cli:
		raise SystemExit('请在当前环境安装 programbench 并检查 PATH')
	return [cli]


def summarize(run_dir: Path) -> dict:
	"""只取本场的逐用例判分；不同分支可能有同名用例，不能用名称作为字典键。"""
	summary = {'resolved': None, 'tests_passed': None, 'results': {}}
	paths = [*run_dir.glob('*.eval.json'), *run_dir.glob('*/*.eval.json')]
	if len(paths) != 1 or paths[0].is_symlink():
		return summary
	data = json.loads(paths[0].read_text(encoding='utf-8'))
	tests = data.get('test_results') if isinstance(data, dict) else None
	if not isinstance(tests, list) or not tests:
		return summary
	counts = dict(passed=0, failure=0, skipped=0)
	for test in tests:
		status = test.get('status') if isinstance(test, dict) else None
		if not isinstance(status, str) or status not in counts:
			return summary
		counts[status] += 1
	summary.update(results=counts, tests_total=len(tests), tests_passed=round(counts['passed'] / len(tests), 4),
		resolved=counts['passed'] == len(tests))
	return summary


def eval_one(run_dir: Path, *, timeout: int) -> None:
	submission = run_dir / "submission.tar.gz"
	if not submission.exists():
		cands = sorted(run_dir.glob("*/submission.tar.gz"))
		if len(cands) == 1:
			submission = cands[0]
		else:
			raise SystemExit(f"{run_dir} 里没有 submission.tar.gz（run.py 是不是没跑完？）")
	meta_path = run_dir / 'run.json'
	if meta_path.is_symlink() or (run_dir / 'eval.log').exists() or any(run_dir.glob('*.eval.json')) or any(run_dir.glob('*/*.eval.json')):
		raise SystemExit('已有判分材料或元数据链接，请使用单独的未判分副本，拒绝覆盖')
	meta = json.loads(meta_path.read_text(encoding='utf-8')) if meta_path.exists() else {}
	if 'eval' in meta or meta.get('dry_run'):
		raise SystemExit('已有判分记录或模拟运行，不执行判分')
	print(f"判分 {run_dir.name}", flush=True)
	command = cli_command() + ["eval", str(run_dir)]
	print("$ " + " ".join(command), flush=True)
	started = time.monotonic()
	timed_out = False
	try:
		done = subprocess.run(command, text=True, capture_output=True, timeout=timeout)
	except subprocess.TimeoutExpired:
		# 超时不是有效判分，不读上次的 .eval.json 冒充本次结果。
		timed_out = True
		done = subprocess.CompletedProcess(command, 124, '', 'ProgramBench 判分超时')
	elapsed = round(time.monotonic() - started, 3)
	(run_dir / "eval.log").write_text((done.stdout or "") + (done.stderr or ""), encoding="utf-8")
	if done.returncode != 0:
		print(f"评测命令退出码 {done.returncode}，日志见 {run_dir / 'eval.log'}", flush=True)
	summary = summarize(run_dir) if done.returncode == 0 else {'resolved': None, 'tests_passed': None, 'results': {}}
	summary.update(elapsed_seconds=elapsed, exit_code=done.returncode, timed_out=timed_out)
	meta["eval"] = summary
	meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
	print(f"结果：resolved={summary['resolved']} 测试通过={summary['tests_passed']} 判分用时={elapsed} 秒", flush=True)
	if done.returncode:
		raise SystemExit(done.returncode)
	if summary['resolved'] is None:
		raise SystemExit('未取得唯一有效的逐用例判分，不能把它计为零分')


def table() -> None:
	rows = []
	for run_dir in sorted(RUNS.glob("*/")):
		meta_path = run_dir / "run.json"
		if not meta_path.exists():
			continue
		meta = json.loads(meta_path.read_text(encoding="utf-8"))
		usage = meta.get("usage") or {}
		evaluated = meta.get("eval") or {}
		rows.append({
			"run": run_dir.name,
			"agent": meta.get("agent"),
			"task": meta.get("task"),
			"resolved": evaluated.get("resolved"),
			"tests": evaluated.get("tests_passed"),
			"total_s": meta.get("elapsed_seconds"),
			"time_source": meta.get('elapsed_source') or ('estimated' if meta.get('finished_late') else 'legacy'),
			"agent_s": (meta.get('timing') or {}).get('agent_seconds'),
			"eval_s": evaluated.get('elapsed_seconds'),
			"input": usage.get("input"),
			"cache": usage.get("cacheRead"),
			"output": usage.get("output"),
		})
	if not rows:
		print("evidence/programbench 下还没有跑过的场次。", flush=True)
		return
	head = ["run", "agent", "task", "resolved", "tests", "total_s", "time_source", "agent_s", "eval_s", "input", "cache", "output"]
	print("\t".join(head))
	for row in rows:
		print("\t".join("—" if row[key] is None else str(row[key]) for key in head))


def main(argv=None) -> int:
	parser = argparse.ArgumentParser(description="ProgramBench 判分", allow_abbrev=False)
	parser.add_argument('--dry-run', action='store_true', help='仅预览判分计划，不检查 CLI、容器或文件')
	parser.add_argument("run_dir", nargs="?", help="run.py 产出的目录")
	parser.add_argument("--all", action="store_true", help="只打印汇总表")
	parser.add_argument("--timeout", type=int, default=21600, help="单场判分最长秒数（默认 6 小时）")
	args = parser.parse_args(argv)
	if args.timeout <= 0:
		parser.error('超时秒数必须为正整数')
	if args.dry_run:
		if not args.run_dir or args.all:
			parser.error('预演需要一个运行目录，不能与 --all 混用')
		print(json.dumps(dict(dry_run=True, action='programbench eval', timeout=args.timeout)))
		return 0
	if args.all:
		table()
		return 0
	if not args.run_dir:
		parser.error("要么给一个目录，要么 --all")
	# 先按当前目录把路径定下来，再切到脚本所在目录（否则相对路径会被拼成 eval/programbench/… 两份）。
	run_dir = Path(args.run_dir).resolve()
	os.chdir(HERE)
	eval_one(run_dir, timeout=args.timeout)
	table()
	return 0


if __name__ == "__main__":
	sys.exit(main())
