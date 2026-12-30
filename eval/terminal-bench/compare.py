"""组装 Harbor 作业；预演只解析非敏感配置，不调用 Harbor、Docker 或解密工具。"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE.parent))
from launch import settings

AGENTS = {'reman': 'reman_agent:RemanRuntimeAgent', 'cc': 'claude_code_npm:ClaudeCodeNpm', 'dsh': 'dsh_agent:DshHarnessAgent'}
WINDOWS = {'reman': 500000, 'dsh': 480000, 'cc': 440000}
JOBS = 'eval/evidence/terminal-bench'
TOOLS = ROOT / 'eval/.cache/tools'


def plan(argv, env):
    p = argparse.ArgumentParser(description='Terminal-Bench 本地单并发评测', allow_abbrev=False)
    p.add_argument('-a', '--agent', required=True, choices=AGENTS)
    p.add_argument('-i', '--include', required=True, action='append')
    p.add_argument('-m', '--model', help='provider/model，显式参数优先于 MODEL 和 CC_MODEL')
    p.add_argument('-t', '--timeout', default=env.get('REMAN_EVAL_TIMEOUT_SEC', 10800))
    p.add_argument('-c', '--context', default=env.get('CONTEXT_WINDOW'))
    p.add_argument('-e', '--effort', '--reasoning', default=env.get('EFFORT', 'high'))
    p.add_argument('--max-output', '--max-output-tokens', default=env.get('MAX_OUTPUT_TOKENS', 65536))
    p.add_argument('--dry-run', action='store_true')
    p.add_argument('--no-delete', action='store_true')
    p.add_argument('--quiet', action='store_true')
    p.add_argument('--force-build', action='store_true')
    args = p.parse_args(argv)
    agent = args.agent
    if not all(re.fullmatch(r'[\w.*?\[\]-]+', task) for task in args.include):
        p.error('题目应为名称或 glob，不接受路径')
    window = args.context if args.context is not None else env.get(agent.upper() + '_WINDOW', WINDOWS[agent])
    default_model = env.get('MODEL', 'deepseek/deepseek-flash')
    if agent == 'cc':
        default_model = env.get('CC_MODEL') or (env.get('MODEL') or 'anthropic/deepseek-flash')
    try:
        cfg = settings(agent, args.model if args.model is not None else default_model, window, args.max_output,
                       args.effort, args.timeout, env.get('CC_COMPACT_PCT', 80))
    except ValueError as error:
        p.error(str(error))
    stamp = env.get('STAMP') or datetime.now().strftime('%m%d-%H%M%S-') + ','.join(re.sub(r'[^\w.-]', '_', task) for task in args.include)
    if not re.fullmatch(r'[\w.,-]+', stamp) or stamp.endswith('.'):
        p.error('STAMP 只能是目录标识')
    if env.get('LIVE_DATA_DIR') and (agent != 'reman' or len(args.include) != 1 or re.search(r'[*?\[]', args.include[0])):
        p.error('LIVE_DATA_DIR 只能绑定一个明确的 reman 试次')
    # Harbor 自己将执行参数存入 config.json。max_timeout_sec 是上限，不会放宽题目原有时限。
    ae = {}
    spec = dict(import_path=AGENTS[agent], model_name=cfg['model'], max_timeout_sec=cfg['timeout'], env=ae)
    job = dict(job_name=f'{agent}-{stamp}', jobs_dir=JOBS, n_concurrent_trials=1, n_attempts=1,
               agents=[spec], datasets=[dict(path=env.get('DATASET') or 'eval/.cache/datasets/terminal-bench', task_names=args.include)],
               environment=dict(delete=agent != 'reman' and not args.no_delete, force_build=args.force_build), quiet=args.quiet)
    if agent != 'reman':
        job['agent_setup_timeout_multiplier'] = 3
    if agent == 'cc':
        # Harbor 对未知 provider 可能原样透传前缀。显式指定 Anthropic 协议，保留实际模型 ID。
        spec['model_name'] = 'anthropic/' + cfg['model'].split('/', 1)[1]
        spec['kwargs'] = {'reasoning_effort': cfg['reasoning']}
        ae.update(CLAUDE_CODE_MAX_CONTEXT_TOKENS=str(cfg['context']), CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=str(cfg['compact_pct']))
        if cfg['max_output'] is not None:
            ae['CLAUDE_CODE_MAX_OUTPUT_TOKENS'] = str(cfg['max_output'])
        for key, target in [('CC_MAX_CONCURRENT_SUBAGENTS', 'CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS'),
                            ('CC_MAX_SUBAGENT_DEPTH', 'CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH')]:
            if env.get(key):
                if not re.fullmatch('[0-9]+', env[key]):
                    p.error(f'{key} 必须是非负整数')
                ae[target] = env[key]
        if env.get('CC_DISALLOWED_TOOLS'):
            if not re.fullmatch(r'[\w.-]+(?:,[\w.-]+)*', env['CC_DISALLOWED_TOOLS']):
                p.error('CC_DISALLOWED_TOOLS 需为逗号分隔的工具名')
            spec['kwargs']['disallowed_tools'] = env['CC_DISALLOWED_TOOLS']
    else:
        prefix = agent.upper() + '_EVAL_'
        ae[prefix + 'TIMEOUT_SEC'] = str(cfg['timeout'])
        ae[prefix + 'REASONING'] = cfg['reasoning']
        ae[prefix + 'CONTEXT_WINDOW'] = str(cfg['context'])
        if cfg['max_output'] is not None:
            ae[prefix + ('MAX_TOKENS' if agent == 'dsh' else 'MAX_OUTPUT_TOKENS')] = str(cfg['max_output'])
    address = env.get('CONTAINER_PROXY') if agent != 'reman' else None
    if address:
        try:
            url = urlsplit(address)
            if (url.scheme not in ('http', 'https') or not url.hostname or url.username is not None or url.query
                    or url.fragment or url.path not in ('', '/') or url.port == 0 or any(c.isspace() for c in address)):
                raise ValueError
        except ValueError:
            p.error('CONTAINER_PROXY 需要不含凭据的 HTTP(S) 代理地址')
        if agent == 'cc':
            ae.update(HTTP_PROXY=address, HTTPS_PROXY=address, NO_PROXY='localhost,127.0.0.1,::1,host.docker.internal')
        else:
            ae['DSH_EVAL_PROXY'] = address
    return args, cfg, job


def main(argv=None):
    args, cfg, job = plan(argv, os.environ)
    agent = args.agent
    summary = dict(agent=agent, tasks=args.include, **cfg, client_model=cfg['model'].split('/', 1)[1], timeout_policy='min(task, limit)',
                   timing='Harbor agent_execution', live_mount=bool(os.environ.get('LIVE_DATA_DIR')))
    summary['harbor_model'] = job['agents'][0]['model_name']
    print(json.dumps(dict(dry_run=args.dry_run, **summary), ensure_ascii=False), flush=True)
    if args.dry_run:
        return 0
    bundle = ROOT / 'eval/.cache/build' / (('claude' if agent == 'cc' else agent) + '-bundle.tar.gz')
    if agent == 'reman' and os.environ.get('REMAN_EVAL_BUNDLE'):
        bundle = ROOT / os.environ['REMAN_EVAL_BUNDLE']
    local = TOOLS / 'bin/harbor.exe'
    harbor = os.environ.get('HARBOR_BIN') or (local if local.is_file() else shutil.which('harbor'))
    if not harbor or not Path(harbor).is_file() or not bundle.is_file():
        raise SystemExit('缺少 Harbor 或对应的离线包，见 eval/terminal-bench/README.md')
    target = ROOT / JOBS / job['job_name']
    if target.exists():
        raise SystemExit('作业目录已存在，请更换 STAMP')
    env = dict(os.environ, PYTHONPATH=str(HERE), PYTHONUTF8='1', LITELLM_LOCAL_MODEL_COST_MAP='True')
    for key in ('CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'REMAN_EVAL_MAX_OUTPUT_TOKENS', 'DSH_EVAL_MAX_TOKENS', 'DSH_EVAL_PROXY'):
        env.pop(key, None)
    ae = job['agents'][0]['env']
    key = (env.get('CC_API_KEY') if agent == 'cc' else env.get('REMAN_EVAL_API_KEY') if agent == 'reman' else None) or env.get('DEEPSEEK_API_KEY')
    if not key:
        raise SystemExit('请显式设置本次评测的模型凭据，见 eval/terminal-bench/README.md')
    if agent == 'cc':
        for key_name in ('CLAUDE_FORCE_OAUTH', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'):
            env.pop(key_name, None)
        env.update(ANTHROPIC_BASE_URL=env.get('CC_BASE_URL') or 'https://api.deepseek.com/anthropic', ANTHROPIC_API_KEY=key)
    else:
        env['DEEPSEEK_API_KEY'] = key
    # HTTP_PROXY 等只属于任务容器，不能改变宿主 Harbor 的网络。
    if agent != 'cc':
        env.update(ae)
    elif cfg['max_output'] is not None:
        env['CLAUDE_CODE_MAX_OUTPUT_TOKENS'] = str(cfg['max_output'])
    if summary['live_mount']:
        live = (ROOT / env['LIVE_DATA_DIR']).resolve()
        live.mkdir(parents=True, exist_ok=False)
        job['environment']['mounts'] = [dict(type='bind', source=live.as_posix(), target='/opt/reman/data')]
    target.mkdir(parents=True, exist_ok=False)
    (target / 'launch.json').write_text(json.dumps(summary, indent=2), encoding='utf-8')
    config = target / 'harbor-input.json'
    config.write_text(json.dumps(job, indent=2), encoding='utf-8')
    return subprocess.run([str(harbor), 'run', '--config', str(config), '--yes'], cwd=ROOT, env=env).returncode


if __name__ == '__main__':
    sys.exit(main())
