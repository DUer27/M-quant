"""独立 Python 策略进程；正式服务由 Docker 隔离，此文件自身不是安全沙箱。"""
import hashlib
import importlib.metadata
import json
import linecache
import os
import re
import sys
import traceback
import types

for stream in (sys.stdin, sys.stdout, sys.stderr):
    stream.reconfigure(encoding='utf-8', errors='strict')
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mquant_api as api

context = api.Context()
strategy = None
file_name = 'strategy.py'


def matches_version(actual, requirement):
    try:
        from packaging.specifiers import SpecifierSet
        return actual in SpecifierSet(requirement if re.match(r'^[<>=!~]', requirement) else '==' + requirement)
    except ImportError:
        actual_version = tuple(int(x) for x in actual.split('.')[:3])
        for part in requirement.split(','):
            match = re.fullmatch(r'\s*(==|!=|>=|<=|>|<)?\s*(\d+(?:\.\d+){0,2})\s*', part)
            if not match:
                raise api.StrategyAPIError('复杂版本表达式需要预装 packaging：' + requirement, 'DEPENDENCY_UNAVAILABLE')
            op, raw = match.groups()
            expected = tuple(int(x) for x in raw.split('.'))
            expected += (0,) * (len(actual_version) - len(expected))
            result = {'==': actual_version == expected, '!=': actual_version != expected, '>=': actual_version >= expected,
                      '<=': actual_version <= expected, '>': actual_version > expected, '<': actual_version < expected}[op or '==']
            if not result: return False
        return True


def load(payload):
    global strategy, file_name
    bundle = payload['bundle']
    api._run_id = payload['runId']
    file_name = bundle['implementation'].get('fileName', 'strategy.py')
    code = bundle['implementation']['code']
    if hashlib.sha256(code.encode('utf-8')).hexdigest() != bundle['sourceSha256']:
        raise api.StrategyAPIError('Python 源码哈希不一致', 'STRATEGY_SNAPSHOT_CHANGED')
    requirements = bundle.get('requirements', {})
    if requirements.get('python') and not matches_version('.'.join(map(str, sys.version_info[:3])), requirements['python']):
        raise api.StrategyAPIError('Python 版本不满足策略声明', 'DEPENDENCY_UNAVAILABLE')
    locked = {}
    for package in requirements.get('packages', []):
        try: actual = importlib.metadata.version(package['name'])
        except importlib.metadata.PackageNotFoundError:
            raise api.StrategyAPIError('缺少预装依赖：' + package['name'], 'DEPENDENCY_UNAVAILABLE')
        if not matches_version(actual, package['version']):
            raise api.StrategyAPIError('依赖版本不符：' + package['name'] + ' ' + actual, 'DEPENDENCY_UNAVAILABLE')
        locked[package['name']] = actual
    compiled = compile(code, file_name, 'exec')
    linecache.cache[file_name] = (len(code), None, code.splitlines(keepends=True), file_name)
    strategy = types.ModuleType('mquant_strategy')
    strategy.__file__ = file_name
    sys.stdout = api._PrintWriter('info')
    sys.stderr = api._PrintWriter('error')
    exec(compiled, strategy.__dict__)
    for optional in ('before_trading_start', 'after_trading_end', 'on_order', 'on_trade'):
        if callable(getattr(strategy, optional, None)):
            raise api.StrategyAPIError('当前日线运行层尚不支持回调：' + optional, 'CAPABILITY_UNAVAILABLE')
    if not callable(getattr(strategy, 'handle_data', None)):
        raise api.StrategyAPIError('策略缺少 handle_data(context, data)', 'STRATEGY_ENTRYPOINT_MISSING')
    return {'pythonVersion': '.'.join(map(str, sys.version_info[:3])), 'packages': locked, 'sourceSha256': bundle['sourceSha256']}


def dispatch(message):
    op, args = message['op'], message.get('args', {})
    api._callback_id = message['id']
    if op == 'load': return load(args)
    if op == 'initialize':
        context._update(args['context'])
        initializer = getattr(strategy, 'initialize', None)
        if initializer is not None:
            if not callable(initializer): raise TypeError('initialize 必须可调用')
            initializer(context)
    elif op == 'bar':
        context._update(args['context'])
        strategy.handle_data(context, api._readonly(args['data']))
    else:
        raise api.StrategyAPIError('未知宿主调用：' + str(op), 'RUNTIME_PROTOCOL_ERROR')
    sys.stdout.flush()
    sys.stderr.flush()
    return None


for line in api._transport_in:
    message = None
    try:
        message = json.loads(line)
        if message.get('type') == 'shutdown': break
        if message.get('type') != 'call': raise ValueError('需要 call 消息')
        value = dispatch(message)
        api._write({'type': 'result', 'id': message['id'], 'value': value})
    except BaseException as error:
        code = getattr(error, 'code', 'STRATEGY_RUNTIME_ERROR')
        if isinstance(error, SyntaxError): code = 'STRATEGY_SYNTAX_ERROR'
        elif isinstance(error, (ImportError, ModuleNotFoundError)): code = 'DEPENDENCY_UNAVAILABLE'
        api._write({'type': 'error', 'id': message.get('id') if isinstance(message, dict) else None,
                    'error': {'name': type(error).__name__, 'code': code, 'message': str(error),
                              'traceback': ''.join(traceback.format_exception(error))}})
        break
