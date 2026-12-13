"""M-quant v1 SDK。所有数据和账户操作由宿主按当前模拟时点处理。"""
import datetime
import json
import sys
import threading
from collections.abc import Mapping
from types import MappingProxyType, SimpleNamespace

_transport_in = sys.stdin
_transport_out = sys.stdout
_owner = threading.get_ident()
_sequence = 0
_run_id = None
_callback_id = None


class StrategyAPIError(RuntimeError):
    def __init__(self, message, code='STRATEGY_RUNTIME_ERROR'):
        super().__init__(message)
        self.code = code


def _write(message):
    _transport_out.write(json.dumps(message, ensure_ascii=False, allow_nan=False) + '\n')
    _transport_out.flush()


def _rpc(method, params=None):
    global _sequence
    if threading.get_ident() != _owner:
        raise StrategyAPIError('平台API只能在顺序策略回调线程中调用', 'CALLBACK_CONTEXT_INVALID')
    _sequence += 1
    request_id = str(_sequence)
    _write({'type': 'rpc', 'id': request_id, 'runId': _run_id,
            'callbackId': _callback_id, 'method': method, 'params': params or {}})
    line = _transport_in.readline()
    if not line:
        raise StrategyAPIError('宿主通信中断', 'RUNTIME_DISCONNECTED')
    response = json.loads(line)
    if response.get('type') != 'rpc_result' or response.get('id') != request_id:
        raise StrategyAPIError('宿主响应顺序不匹配', 'RUNTIME_PROTOCOL_ERROR')
    if response.get('error'):
        raise StrategyAPIError(response['error']['message'], response['error'].get('code', 'STRATEGY_RUNTIME_ERROR'))
    return response.get('value')


class ReadOnlyMap(Mapping):
    def __init__(self, values):
        object.__setattr__(self, '_values', MappingProxyType(values))
    def __getitem__(self, key): return self._values[key]
    def __iter__(self): return iter(self._values)
    def __len__(self): return len(self._values)
    def __getattr__(self, key):
        try: return self._values[key]
        except KeyError: raise AttributeError(key) from None
    def __setattr__(self, key, value): raise AttributeError('平台视图只读')


def _readonly(value):
    if isinstance(value, dict):
        return ReadOnlyMap({key: _readonly(item) for key, item in value.items()})
    if isinstance(value, list):
        return tuple(_readonly(item) for item in value)
    return value


class Context:
    def __init__(self):
        object.__setattr__(self, 'state', {})

    def __setattr__(self, name, value):
        if name != 'state':
            raise AttributeError('context 的账户和时钟字段只读')
        object.__setattr__(self, name, value)

    def _update(self, values):
        for key, value in values.items():
            if key == 'current_dt':
                value = datetime.datetime.fromisoformat(value) if value else None
            else:
                value = _readonly(value)
            object.__setattr__(self, key, value)


class _Log:
    def _emit(self, level, message, *args, **fields):
        if args:
            message = str(message) % args
        return _rpc('log', {'level': level, 'message': str(message), 'fields': fields})

    def debug(self, message, *args, **fields): return self._emit('debug', message, *args, **fields)
    def info(self, message, *args, **fields): return self._emit('info', message, *args, **fields)
    def warning(self, message, *args, **fields): return self._emit('warning', message, *args, **fields)
    def error(self, message, *args, **fields): return self._emit('error', message, *args, **fields)


log = _Log()


class _PrintWriter:
    def __init__(self, level):
        self.buffer = ''
        self.level = level

    def write(self, text):
        self.buffer += str(text)
        while '\n' in self.buffer or len(self.buffer) > 16384:
            if '\n' in self.buffer:
                line, self.buffer = self.buffer.split('\n', 1)
            else:
                line, self.buffer = self.buffer[:16384], self.buffer[16384:]
            if line:
                log._emit(self.level, line)
        return len(text)

    def flush(self):
        if self.buffer:
            line, self.buffer = self.buffer, ''
            log._emit(self.level, line)


def get_history(securities, fields, count, *, frequency='1d', end=None, adjust='none'):
    if hasattr(end, 'isoformat'):
        end = end.isoformat()
    return _rpc('get_history', dict(securities=securities, fields=fields, count=count, frequency=frequency, end=end, adjust=adjust))


def get_current_data(securities=None): return _rpc('get_current_data', {'securities': securities})
def get_universe(universe_id, *, as_of=None):
    if hasattr(as_of, 'isoformat'): as_of = as_of.isoformat()
    return _rpc('get_universe', dict(universe_id=universe_id, as_of=as_of))
def get_fundamentals(securities, fields, *, as_of=None):
    if hasattr(as_of, 'isoformat'): as_of = as_of.isoformat()
    return _rpc('get_fundamentals', dict(securities=securities, fields=fields, as_of=as_of))
def order(security, amount): return _rpc('order', dict(security=security, amount=amount))
def order_target(security, amount): return _rpc('order_target', dict(security=security, amount=amount))
def order_value(security, value): return _rpc('order_value', dict(security=security, value=value))
def order_target_value(security, value): return _rpc('order_target_value', dict(security=security, value=value))
def cancel_order(order_id): return _rpc('cancel_order', {'order_id': order_id})
def get_orders(): return _rpc('get_orders')
def get_trades(): return _rpc('get_trades')
def run_daily(*args, **kwargs):
    raise StrategyAPIError('此版本只实现日线 handle_data 顺序回调，定时回调尚未实现', 'CAPABILITY_UNAVAILABLE')
