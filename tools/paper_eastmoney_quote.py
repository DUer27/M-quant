"""Decode a single Eastmoney stock/get L1 response for the paper quote worker."""
from datetime import datetime

from quote_schema import CHINA, number, validate_quote


URL = 'https://push2.eastmoney.com/api/qt/stock/get'
FIELDS = ','.join('f' + str(n) for n in (
    *range(11, 21), *range(31, 41), *range(43, 49), 51, 52, 57, 58, 59, 60, 86, 168, 530,
))


def params(code):
    return {'secid': ('1.' if code.startswith('6') else '0.') + code,
            'fltt': '2', 'invt': '2', 'fields': FIELDS}


def parse_eastmoney(body, code, received):
    """Keep source time, public price limits and lot sizes distinct from local metadata."""
    data = body.get('data') if isinstance(body, dict) and body.get('rc') == 0 else None
    if not isinstance(data, dict) or data.get('f57') != code:
        raise ValueError('东方财富报价缺失或证券代码不符')
    name = data.get('f58')
    if not isinstance(name, str) or not name.strip():
        raise ValueError('东方财富证券名称缺失')

    def field(n, positive=True):
        value = data.get('f' + str(n))
        if type(value) not in (int, float, str):
            raise ValueError(f'东方财富字段 f{n} 无效')
        return number(value, positive)

    def shares(n):
        # stock/get reports both cumulative volume and book depth in lots.
        quantity = field(n) * 100
        if quantity > 2 ** 53 - 1 or abs(quantity - round(quantity)) > 1e-6:
            raise ValueError('东方财富手数无法转换为整股')
        return round(quantity)

    def levels(first):
        return [{'price': field(n), 'shares': shares(n + 1)} for n in range(first, first - 10, -2)]

    # f86 is the quote's Unix timestamp in seconds. Never use the HTTP receipt
    # time as a substitute, even when the other quote in the pair is fresh.
    stamp = field(86)
    if not stamp.is_integer() or not 1_000_000_000 <= stamp < 10_000_000_000:
        raise ValueError('东方财富行情源时间无效')
    prior, lower, upper = field(60), field(52), field(51)
    if not lower < prior < upper or ('f59' in data and field(59) != 2):
        raise ValueError('东方财富昨收、价格精度或涨跌停字段无效')
    row = {'code': code, 'name': name.strip(), 'source': 'eastmoney.quote',
           'source_time': datetime.fromtimestamp(stamp, CHINA).isoformat(),
           'last': field(43), 'high': field(44), 'low': field(45), 'open': field(46),
           'volume_shares': shares(47), 'amount_yuan': field(48), 'previous_close': prior,
           'bids': levels(19), 'asks': levels(39),
           'reported_limit_candidates': {'upper': upper, 'lower': lower}}
    # Rounded lot counts can differ by up to one lot from actual turnover.
    if not (row['low'] * (row['volume_shares'] - 100) <= row['amount_yuan']
            <= row['high'] * (row['volume_shares'] + 100)):
        raise ValueError('东方财富成交额与成交量口径不符')
    if row['low'] < lower or row['high'] > upper:
        raise ValueError('东方财富价格超出涨跌停范围')
    if data.get('f168') not in (None, '-'):
        row['turnover_pct'] = field(168, positive=False)
    return validate_quote(row, received)
