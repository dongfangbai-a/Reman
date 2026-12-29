"""TB、PB 共用的纯参数与事件解析。不访问环境、凭据、文件或容器。"""
import json
import re


def positive(value):
    if not re.fullmatch(r'[0-9]+', str(value)) or not 0 < int(value) <= 2**53 - 1:
        raise ValueError('应为正整数')
    return int(value)


def settings(agent, model, context, output, effort, timeout, compact_pct=80):
    """model 为本地 provider/model；实际发给客户端的名称由协议决定。"""
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.:+/-]*', model) or re.search(r'(^|/)sk-', model, re.I) or '//' in model:
        raise ValueError('模型须为 provider/model，不能包含凭据、地址或空格')
    if agent == 'reman' and not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', model.partition('/')[0]):
        raise ValueError('Reman 供应商标识只接受小写字母、数字与分段横杠')
    if effort not in ('low', 'medium', 'high', 'xhigh', 'max', 'off'):
        raise ValueError('不支持的思考强度')
    if agent == 'dsh' and effort not in ('off', 'low', 'high', 'max'):
        raise ValueError('dsh 只支持 off、low、high、max')
    if agent != 'dsh' and effort == 'off':
        raise ValueError('off 仅支持 dsh')
    window = positive(context)
    limit = None if output in (None, '', 'none') else positive(output)
    if limit is not None and limit >= window:
        raise ValueError('输出上限必须小于上下文窗口')
    result = dict(model=model, context=window, max_output=limit, reasoning=effort, timeout=positive(timeout))
    if agent == 'cc':
        if positive(compact_pct) > 100:
            raise ValueError('CC 压缩百分比必须在 1 到 100 之间')
        result['compact_pct'] = int(compact_pct)
    return result


def reman_models(provider, model, context, max_output):
    """生成试次的 models.json。只授权主模型，主成员和下属共用同一供应商与模型名。"""
    ref = dict(provider=provider['id'], model=model)
    entry = dict(model=model, displayName=model, contextWindow=context, vision=True, allowMemberAllocation=True)
    if max_output is not None:
        entry['maxOutputTokens'] = max_output
    return dict(defaultModel=ref, defaultSubMemberModel=ref.copy(), providers=[dict(provider, models=[entry])])


def dsh_usage(lines):
    """按 (turn, step) 取最后一次上报。缺少 usage 或必需分段时对应合计未知。"""
    steps = {}
    tools = 0
    for i, line in enumerate(lines):
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        if event.get('type') == 'tool_call':
            tools += 1
        if event.get('type') != 'status' or event.get('phase') != 'step_end':
            continue
        key = (event['turn'], event['step']) if all(type(event.get(k)) is int for k in ('turn', 'step')) else i
        usage = event.get('usage')
        steps[key] = usage if isinstance(usage, dict) else {}

    def total(field):
        # dsh 的 cacheWriteTokens 是可选增量；仅在有效用量内省略时按无增量处理。
        values = [u.get(field, 0 if field == 'cacheWriteTokens' and 'inputTokens' in u else None) for u in steps.values()]
        return sum(values) if values and all(type(n) is int and n >= 0 for n in values) else None

    fields = ('inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens')
    result = {k: total(k) for k in fields}
    return dict(result, steps=len(steps), toolCalls=tools)


def dsh_input(usage, *, include_cache):
    parts = [usage['inputTokens'], usage['cacheWriteTokens']]
    if include_cache:
        parts.append(usage['cacheReadTokens'])
    return sum(parts) if None not in parts else None


def dsh_patch(model_id, context, max_output, effort):
    # JSON 是 YAML 的子集；两处选择用同一个模型和思考档，不让会话默认值覆盖供应商配置。
    entry = dict(id=model_id, name=model_id, contextWindow=context, inputModalities=['text', 'image'],
                 systemPromptUpdate='in-history', toolUpdate='addition-only')
    if max_output is not None:
        entry['maxTokens'] = max_output
    return json.dumps([
        {'id': 'llm-deepseek', 'config': {'reasoningEffort': effort, 'models': [entry]}},
        {'id': 'agent-default-model', 'config': {'provider': 'deepseek-official', 'model': model_id, 'reasoningEffort': effort}},
    ]) + '\n'
