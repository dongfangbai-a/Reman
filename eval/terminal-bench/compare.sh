#!/usr/bin/env bash
# 兼容 Git Bash 入口；计划、预演与实际 Harbor 参数由同一个解析器生成。
set -euo pipefail
cd "$(dirname "$0")/../.."
exec python -B -X utf8 eval/terminal-bench/compare.py "$@"
