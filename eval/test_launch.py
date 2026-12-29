"""纯本地回归：不加载 Harbor，不访问 Docker、用户凭据、模型或真实运行目录。"""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
TASK = 'rs__jplot.2a54bcc'
KEY = 'TEST_PRIVATE_VALUE'
AGENTS = ('cc', 'dsh', 'reman')
OVERRIDES = ['--context', '300000', '--max-output', '64000', '--model', 'auto/demo', '--reasoning', 'high', '--timeout', '123']


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


tb = load('tb_compare', 'terminal-bench/compare.py')
pb = load('pb_run', 'programbench/run.py')
grader = load('pb_eval', 'programbench/eval.py')
compat = load('pb_patch', 'programbench/patch_programbench.py')


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


class LaunchTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=HERE, prefix='.launch-test-')))
        self.build = self.root / 'eval/.cache/build'
        self.runs = self.root / 'runs'
        stack.enter_context(patch.multiple(pb, RUNS=self.runs, BUILD=self.build))
        stack.enter_context(patch.multiple(tb, ROOT=self.root, TOOLS=self.root / 'tools'))
        stack.enter_context(patch.dict(os.environ, {'DEEPSEEK_API_KEY': KEY}, clear=True))
        self.out = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self.proc = stack.enter_context(patch('subprocess.run', side_effect=AssertionError('意外执行外部命令')))
        stack.enter_context(patch('subprocess.Popen', side_effect=AssertionError('意外启动进程')))
        stack.enter_context(patch('socket.create_connection', side_effect=AssertionError('不应访问网络')))

    def test_dry_run(self):
        os.environ.update(LIVE_DATA_DIR=str(self.root / 'live'), CC_API_KEY=KEY, CC_BASE_URL='http://user:secret@localhost')
        with patch.object(pb, 'api_key', side_effect=AssertionError), patch.object(Path, 'mkdir', side_effect=AssertionError), \
                patch.object(Path, 'open', side_effect=AssertionError), patch.object(grader, 'cli_command', side_effect=AssertionError):
            for agent in reversed(AGENTS):
                if agent != 'reman':
                    os.environ.pop('LIVE_DATA_DIR', None)
                self.assertEqual(tb.main(['-a', agent, '-i', 'demo', '--dry-run', *OVERRIDES]), 0)
                self.assertEqual(pb.main(['--agent', agent, '--task', TASK, '--dry-run', *OVERRIDES]), 0)
            self.assertEqual(grader.main(['--dry-run', 'not-a-real-run']), 0)
        plans = list(map(json.loads, self.out.getvalue().splitlines()))
        self.assertEqual(len(plans), 7)
        for plan in plans[:-1]:
            self.assertTrue(plan['dry_run'])
            self.assertEqual([plan[k] for k in ('timeout', 'model', 'context', 'max_output', 'reasoning')],
                             [123, 'auto/demo', 300000, 64000, 'high'])
        self.assertNotIn(KEY, self.out.getvalue())
        self.assertNotIn('secret', self.out.getvalue())
        self.assertEqual(list(self.root.iterdir()), [])

    def test_invalid_options_fail_before_io(self):
        for options in [['--prune'], ['--rm-container'], ['--finish', 'old']]:
            with self.assertRaises(SystemExit):
                pb.main(['--dry-run', *options])
        for options in [['--timeout', '0'], ['--context', '-4'], ['--max-output', '0'], ['--context', '10', '--max-output', '11'],
                        ['--reasoning', 'xhigh'], ['--model', 'no-provider'], ['--model', 'demo/bad\nvalue']]:
            for entry, args in [(pb.main, ['--task', TASK, '--agent', 'dsh']), (tb.main, ['-a', 'dsh', '-i', 'demo'])]:
                with self.assertRaises(SystemExit) as error:
                    entry([*args, *options])
                self.assertEqual(error.exception.code, 2)
        for options in [['--ae', 'MODEL=other'], ['--agent-timeout-multiplier', '5'], ['--config', 'other']]:
            with self.assertRaises(SystemExit):
                tb.main(['-a', 'cc', '-i', 'fixture', *options])
        self.assertEqual(list(self.root.iterdir()), [])

    def test_tb_job_matches_settings_and_clears_stale_output(self):
        self.build.mkdir(parents=True)
        harbor = tb.TOOLS / 'bin/harbor.exe'
        harbor.parent.mkdir(parents=True)
        harbor.touch()
        self.proc.side_effect = None
        self.proc.return_value = subprocess.CompletedProcess([], 0)
        os.environ.update(STAMP='sample', CC_MODEL='anthropic/ignore-me', CONTAINER_PROXY='http://fixture:1234',
                          REMAN_EVAL_MAX_OUTPUT_TOKENS='10', DSH_EVAL_MAX_TOKENS='11', CLAUDE_CODE_MAX_OUTPUT_TOKENS='12')
        for agent in AGENTS:
            (self.build / (('claude' if agent == 'cc' else agent) + '-bundle.tar.gz')).touch()
            args = ['-a', agent, '-i', 'demo', *OVERRIDES]
            self.assertEqual(tb.main(args), 0)
            config = Path(self.proc.call_args.args[0][3])
            spec = read(config)['agents'][0]
            self.assertEqual(spec['max_timeout_sec'], 123)
            self.assertEqual(spec['model_name'], 'anthropic/demo' if agent == 'cc' else 'auto/demo')
            self.assertEqual(read(config.parent / 'launch.json')['client_model'], 'demo')
            self.assertNotIn(KEY, config.read_text())
            self.assertNotIn(KEY, (config.parent / 'launch.json').read_text())
            env = spec['env']
            if agent == 'cc':
                self.assertEqual(spec['kwargs']['reasoning_effort'], 'high')
                self.assertEqual(env['CLAUDE_CODE_MAX_CONTEXT_TOKENS'], '300000')
                self.assertEqual(env['CLAUDE_CODE_MAX_OUTPUT_TOKENS'], '64000')
                self.assertNotIn('HTTP_PROXY', self.proc.call_args.kwargs['env'])
            else:
                prefix = agent.upper() + '_EVAL_'
                self.assertEqual(env[prefix + 'REASONING'], 'high')
                self.assertEqual(env[prefix + 'CONTEXT_WINDOW'], '300000')
                self.assertIn('64000', env.values())
            with self.assertRaises(SystemExit):
                tb.main(args)
            with patch.dict(os.environ, STAMP='uncapped', MAX_OUTPUT_TOKENS=''):
                tb.main(['-a', agent, '-i', 'demo'])
                sent = self.proc.call_args.kwargs['env']
                for key in ('REMAN_EVAL_MAX_OUTPUT_TOKENS', 'DSH_EVAL_MAX_TOKENS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'):
                    self.assertNotIn(key, sent)

    def test_reman_trial_models(self):
        from launch import reman_models
        provider = dict(id='main', name='显示名', baseUrl='https://gateway.invalid', apiKey=KEY)
        config = reman_models(provider, 'group/demo', 300000, None)
        config['providers'].append(dict(id='search', models=[]))
        ref = dict(provider='main', model='group/demo')
        self.assertEqual(config['defaultModel'], ref)
        self.assertEqual(config['defaultSubMemberModel'], ref)
        granted = [(p['id'], m['model']) for p in config['providers'] for m in p['models'] if m.get('allowMemberAllocation')]
        self.assertEqual(granted, [('main', 'group/demo')])
        self.assertNotIn('maxOutputTokens', config['providers'][0]['models'][0])
        self.assertNotIn('defaultReasoning', config)

    def test_pb_simulated_runs(self):
        self.build.mkdir(parents=True)
        now = [0]
        seen = []
        def fake(command, **options):
            seen.append(command)
            self.assertNotIn(KEY, str(command))
            text = ''
            if command[:2] == ['docker', 'run']:
                now[0] = 4
            elif 'input' in options:
                config = json.loads(options['input'])
                self.assertEqual(config['defaultSubMemberModel'], dict(provider='auto', model='demo'))
                self.assertEqual(config['defaultModel'], config['defaultSubMemberModel'])
                model = config['providers'][0]['models'][0]
                self.assertIs(model['allowMemberAllocation'], True)
                self.assertEqual((model['model'], model['contextWindow'], model['maxOutputTokens']), ('demo', 300000, 64000))
                (next(self.runs.glob('*-reman-*')) / 'reman-data/runtime.sqlite').touch()
            elif '--dump-config' in command[-1]:
                text = '  model: demo\n  contextWindow: 300000\n  reasoningEffort: high\n  maxTokens: 64000\n'
            elif command[-1].startswith('timeout '):
                self.assertIn('TERM 123 ', command[-1])
                now[0] = 10
                if 'claude -p' in command[-1]:
                    self.assertIn('--model auto/demo --effort high', command[-1])
                    text = json.dumps(dict(type='result', usage=dict(input_tokens=4, cache_read_input_tokens=6, output_tokens=2)))
                else:
                    text = json.dumps(dict(type='status', phase='step_end', usage=dict(inputTokens=4, cacheReadTokens=6, outputTokens=2)))
            elif command[:2] == ['docker', 'cp'] and command[2].endswith(':/tmp/submission.tar.gz'):
                now[0] = 13
                Path(command[3]).touch()
            return subprocess.CompletedProcess(command, 0, text, '')

        def probe(name, action, *args, **options):
            if action == 'init':
                self.assertEqual((args[0], args[1], args[-1]), ('auto', 'demo', 'high'))
            elif action == 'send':
                now[0] = 5
            elif action == 'wait':
                now[0] = 10
            elif action == 'usage':
                now[0] = 12
            self.assertNotEqual(action, 'stop')
            return dict(ok=True, aiId='demo', quiescent=True, busy=[], usage=dict(inputTokens=10, cachedTokens=6, outputTokens=2))

        self.proc.side_effect = fake
        with patch.object(pb, 'ensure_network'), patch.object(pb, 'ensure_proxy'), patch.object(pb, 'reman_probe', probe), \
                patch.object(pb.time, 'monotonic', side_effect=lambda: now[0]):
            for agent in AGENTS:
                now[0] = 0
                seen.clear()
                (self.build / (('claude' if agent == 'cc' else agent) + '-bundle.tar.gz')).touch()
                self.assertEqual(pb.main(['--task', TASK, '--agent', agent, *OVERRIDES]), 0)
                run = next(self.runs.glob(f'*-{agent}-*'))
                meta = read(run / 'run.json')
                self.assertEqual(meta['usage'], dict(input=4, cacheRead=6, output=2))
                self.assertEqual(meta['timing'], dict(source='monotonic', outcome='done', prepare_seconds=4, agent_seconds=6, collect_seconds=3))
                self.assertEqual(meta['elapsed_seconds'], 13)
                self.assertEqual(meta['context'], 300000)
                self.assertNotIn(KEY, str(meta))
                self.assertEqual((run / 'prompt.txt').read_bytes(), (pb.HERE / 'prompts' / f'{TASK}.md').read_bytes())
                if agent == 'cc':
                    self.assertIn('CLAUDE_CODE_EFFORT_LEVEL=high', str(seen))
                    self.assertIn('CLAUDE_CODE_MAX_CONTEXT_TOKENS=300000', str(seen))
                if agent == 'dsh':
                    self.assertIn('"maxTokens": 64000', str(seen))
                    self.assertIn('"contextWindow": 300000', str(seen))
                self.assertEqual(seen[-1][1], 'stop')
        self.assertNotIn(KEY, self.out.getvalue())

    def test_shared_proxy_and_network_fail_closed(self):
        with patch.object(pb, 'sh', side_effect=['pb-net', 'false']):
            with self.assertRaises(RuntimeError):
                pb.ensure_network()
        info = [{'State': {'Running': True}, 'Config': {'Env': ['ALLOW=other']}}]
        with patch.object(pb, 'sh', side_effect=['pb-proxy', json.dumps(info)]) as commands:
            with self.assertRaises(RuntimeError):
                pb.ensure_proxy(pb.DEFAULT_GATEWAY)
            self.assertEqual(commands.call_count, 2)

    def test_shared_deadline(self):
        now = [0]
        def probe(name, action, *args, **kwargs):
            if action == 'wait' and args[0] == 'child':
                self.assertEqual(args[-1], 1000)
                now[0] = 3
            if action == 'busy':
                now[0] = 2
            return dict(ok=True, quiescent=True, busy=['child'])
        with patch.object(pb, 'reman_probe', probe), patch.object(pb.time, 'monotonic', side_effect=lambda: now[0]):
            self.assertEqual(pb.wait_for_members('demo', 'main', 3), 'timeout')

    def test_late_finish_preserves_provenance(self):
        for old in [False, True]:
            run = self.root / (('0123-0000' if old else '0123-0123') + '-cc-' + TASK)
            run.mkdir()
            (run / 'agent.log').touch()
            if not old:
                pb.write_json(run / 'launch.json', dict(task=TASK, agent='cc', container='pb-' + run.name, context=400000, reasoning='low'))
                pb.write_json(run / 'agent-timing.json', dict(source='monotonic', agent_seconds=30))
            saved = {'Config': {'Labels': {'reman.programbench.run': run.name}, 'Entrypoint': ['/bin/sh'],
                                'Cmd': ['-c', 'sleep infinity']}, 'State': {'Running': False},
                     'Mounts': [{'Type': 'bind', 'Source': str(run / 'cc-projects'), 'Destination': pb.PERSIST['cc'][0]}]}
            with patch.object(pb, 'collect', return_value=run / 'submission.tar.gz'), patch.object(pb, 'sh', return_value=json.dumps([saved])) as sh:
                pb.finish_run(str(run))
                if not old:
                    self.assertEqual([call.args[0][1] for call in sh.call_args_list], ['inspect', 'start', 'stop'])
                meta = read(run / 'run.json')
                self.assertEqual(meta['timing']['agent_seconds'], None if old else 30)
                self.assertEqual(meta['context'], None if old else 400000)
                self.assertIsNone(meta['elapsed_seconds'])
                with self.assertRaises(SystemExit):
                    pb.finish_run(str(run))

    def test_late_finish_rejects_wrong_mount(self):
        run = self.root / ('0123-0000-cc-' + TASK)
        run.mkdir()
        (run / 'agent.log').touch()
        with patch.object(pb, 'sh', return_value='[{"Mounts": []}]') as commands, self.assertRaises(SystemExit):
            pb.finish_run(str(run))
        self.assertEqual(commands.call_count, 1)
        self.assertFalse((run / 'run.json').exists())

    def test_grading_clock(self):
        (self.root / 'submission.tar.gz').touch()
        pb.write_json(self.root / 'run.json', {'timing': {'agent_seconds': 12}})
        def generate(*args, **options):
            pb.write_json(self.root / 'demo.eval.json', {'test_results': [{'name': 'test', 'status': 'passed'}]})
            return subprocess.CompletedProcess([], 0, '', '')
        self.proc.side_effect = generate
        with patch.object(grader, 'cli_command', return_value=['fixture']), patch.object(grader.time, 'monotonic', side_effect=[10, 16, 20, 50]):
            grader.eval_one(self.root, timeout=30)
            meta = read(self.root / 'run.json')
            self.assertEqual(meta['timing']['agent_seconds'], 12)
            self.assertEqual(meta['eval']['elapsed_seconds'], 6)
            self.assertTrue(meta['eval']['resolved'])
            with self.assertRaises(SystemExit):
                grader.eval_one(self.root, timeout=30)
            self.assertEqual(read(self.root / 'run.json'), meta)
            other = self.root / 'other'
            other.mkdir()
            (other / 'submission.tar.gz').touch()
            self.proc.side_effect = subprocess.TimeoutExpired([], 30)
            with self.assertRaises(SystemExit):
                grader.eval_one(other, timeout=30)
            self.assertIsNone(read(other / 'run.json')['eval']['resolved'])
            self.assertTrue(read(other / 'run.json')['eval']['timed_out'])

    def test_official_statuses_keep_duplicate_names_and_skips(self):
        pb.write_json(self.root / 'demo.eval.json', {'test_results': [
            {'name': 'same', 'status': 'passed'}, {'name': 'same', 'status': 'failure'}, {'status': 'skipped'}]})
        summary = grader.summarize(self.root)
        self.assertEqual(summary['tests_total'], 3)
        self.assertEqual(summary['tests_passed'], 0.3333)
        self.assertFalse(summary['resolved'])

    def test_compat_patch_is_opt_in_and_keeps_timeouts(self):
        path = self.root / 'example.py'
        source = 'def f():\n    if True:\n        if True:\n            if True:\n' + compat.PLUGIN_OLD + '\n' + compat.MKSTEMP_OLD + '\n' + compat.PROXY_OLD + '\n        # --timeout=123\n'
        path.write_text(source, encoding='utf8')
        with patch.object(compat, 'find_eval_module', return_value=path):
            self.assertEqual(compat.main([]), 1)
            self.assertEqual(path.read_text(encoding='utf8'), source)
            with patch.object(sys, 'prefix', str(self.root)):
                self.assertEqual(compat.main(['--apply']), 0)
                self.assertEqual(compat.main(['--check']), 0)
            self.assertIn('--timeout=123', path.read_text(encoding='utf8'))
            path.write_text('s/--timeout=', encoding='utf8')
            with self.assertRaises(SystemExit):
                compat.main(['--check'])

    def test_no_implicit_local_credentials_or_proxy(self):
        with patch.dict(os.environ, {'LOCALAPPDATA': str(self.root)}, clear=True):
            with self.assertRaises(SystemExit):
                pb.api_key()
            for agent in ('cc', 'dsh'):
                _, _, job = tb.plan(['-a', agent, '-i', 'demo'], {})
                self.assertFalse(any('PROXY' in key for key in job['agents'][0]['env']))
            with patch.dict(os.environ, PB_GATEWAY='https://user:secret@invalid'):
                with self.assertRaises(SystemExit):
                    pb.gateway_url()
            with patch.dict(os.environ, PB_GATEWAY='https://gateway.invalid:443'):
                self.assertEqual(pb.gateway_url(), 'https://gateway.invalid:443')

    def test_shared_dsh_usage(self):
        def event(step, usage):
            return json.dumps(dict(type='status', phase='step_end', turn=1, step=step, usage=usage))
        valid = dict(inputTokens=10, cacheWriteTokens=4, cacheReadTokens=20, outputTokens=2)
        lines = [event(1, valid), event(1, valid), '{"type":"tool_call"}', '[]', 'unrelated']
        usage = pb.dsh_usage(iter(lines))
        self.assertEqual((usage['steps'], usage['toolCalls']), (1, 1))
        self.assertEqual(pb.dsh_input(usage, include_cache=True), 34)
        self.assertEqual(pb.parse_dsh_usage('\n'.join(lines)), dict(input=14, cacheRead=20, output=2))
        for bad in (None, 'invalid', {}, dict(inputTokens=False, cacheReadTokens=-1)):
            usage = pb.dsh_usage([*lines, event(2, bad)])
            self.assertIsNone(pb.dsh_input(usage, include_cache=True))
            self.assertIsNone(usage['outputTokens'])
            self.assertIsNone(usage['cacheReadTokens'])

    def test_missing_usage_and_duplicates(self):
        self.assertIsNone(pb.parse_cc_usage('{"type":"assistant","usage":{"input_tokens":12}}')['input'])
        self.assertIsNone(pb.parse_dsh_usage('')['output'])
        line = json.dumps(dict(type='status', phase='step_end', turn=1, step=2, usage=dict(inputTokens=10)))
        self.assertEqual(pb.parse_dsh_usage(line + '\n' + line), dict(input=10, cacheRead=None, output=None))


if __name__ == '__main__':
    unittest.main()
