"""采集新浪原始历史分单资金流；不把未证实等价的字段改名成聚宽数据。"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import sqlite3
import time
from datetime import datetime, timezone

import requests

from strategy_pool_history import ROOT, DATA, read, sha256, symbol_aliases
from prepare_ohlcv_pool_backtests import atomic

ENDPOINT = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_qsfx_lscjfb'
FIELDS = ['trade', 'changeratio', 'turnover', 'netamount', 'ratioamount', 'r0', 'r1', 'r2', 'r3', 'r0_net', 'r1_net', 'r2_net', 'r3_net']


def main(limit=None):
    membership = read(DATA / 'memberships/000300.json')['memberships']
    codes = sorted({code for values in membership.values() for code in values})
    if limit:
        codes = codes[:limit]
    aliases = symbol_aliases()
    annual = read(ROOT / 'outputs/long-backtest/latest-snapshot.json')
    database = ROOT / 'outputs/long-backtest/snapshots' / annual['snapshotId'] / 'data.sqlite'
    directory = DATA / 'raw/fundflow/sina'
    directory.mkdir(parents=True, exist_ok=True)
    collected, failures, consecutive_failures = [], [], 0
    session = requests.Session()
    with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True) as connection:
        calendar = [row[0] for row in connection.execute("SELECT date FROM calendar WHERE date BETWEEN '2022-01-01' AND '2025-12-31' ORDER BY date")]
        for index, code in enumerate(codes):
            canonical = aliases.get(code, code)
            symbol = ('sh' if code.startswith('6') else 'sz') + code
            path = directory / (symbol + '.json.gz')
            parameters = {'page': 1, 'num': 10000, 'sort': 'opendate', 'asc': 0, 'daima': symbol}
            try:
                if path.exists():
                    with gzip.open(path, 'rt', encoding='utf-8') as stream:
                        record = json.load(stream)
                    if record['parameters'] != parameters:
                        raise ValueError('缓存身份冲突')
                else:
                    response = session.get(ENDPOINT, params=parameters, headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://vip.stock.finance.sina.com.cn/moneyflow/'}, timeout=(5, 25))
                    response.raise_for_status()
                    rows = response.json()
                    if not isinstance(rows, list):
                        raise ValueError('来源未返回原始记录数组')
                    record = {'schema': 'mquant-sina-original-fundflow.v1', 'source': response.url, 'parameters': parameters,
                              'retrievedAt': datetime.now(timezone.utc).isoformat(), 'rows': rows}
                    temporary = path.with_suffix('.tmp')
                    with gzip.open(temporary, 'wt', encoding='utf-8', compresslevel=5) as stream:
                        json.dump(record, stream, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
                    temporary.replace(path)
                    time.sleep(1)
                rows = record['rows']
                dates = [row['opendate'] for row in rows]
                if len(dates) != len(set(dates)) or dates != sorted(dates, reverse=True):
                    raise ValueError('来源日期重复或顺序异常')
                invalid = []
                for row in rows:
                    if not '2022-01-01' <= row['opendate'] <= '2025-12-31':
                        continue
                    if any(field not in row or not math.isfinite(float(row[field])) for field in FIELDS):
                        invalid.append(row['opendate'])
                supplied = set(dates)
                required = set(day for day in calendar if code in membership.get(day, []))
                gaps = sorted(required - supplied)
                # 停牌状态仅解释缺失，不用0伪造原始净流量。
                statuses = {day: json.loads(payload) for day, payload in connection.execute('SELECT date,payload FROM bars WHERE code=? AND date BETWEEN ? AND ?', (canonical, '2022-01-01', '2025-12-31'))}
                trading_gaps = [day for day in gaps if statuses.get(day, {}).get('tradestatus') == '1']
                item = {'code': code, 'canonicalCode': canonical, 'file': path.relative_to(ROOT).as_posix(), 'sha256': sha256(path),
                        'rawRows': len(rows), 'targetRows': sum('2023-01-01' <= day <= '2025-12-31' for day in dates),
                        'firstDate': min(dates, default=None), 'lastDate': max(dates, default=None), 'missingRequiredDates': gaps,
                        'missingTradingDates': trading_gaps, 'invalidDates': invalid}
                collected.append(item)
                consecutive_failures = 0
                print(json.dumps({'phase': 'sina_fundflow', 'processed': index + 1, 'total': len(codes), 'code': code,
                                  'targetRows': item['targetRows'], 'tradingGaps': len(trading_gaps)}), flush=True)
            except Exception as error:
                failures.append({'code': code, 'message': str(error)})
                consecutive_failures += 1
                print(json.dumps({'phase': 'source_failure', 'code': code, 'message': str(error)}), flush=True)
                time.sleep(1)
            manifest = {'schema': 'mquant-sina-historical-fundflow-manifest.v1', 'status': 'raw_collection_in_progress',
                        'requestedRange': {'start': '2023-01-01', 'end': '2025-12-31'}, 'targetSecurities': len(codes),
                        'sources': collected, 'failures': failures, 'joinquantFieldEquivalenceVerified': False,
                        'netAmountUnit': 'CNY original provider values; not JoinQuant ten-thousand CNY',
                        'providerGroupNames': ['超大单', '大单', '小单', '散单'],
                        'policy': '保留r0/r1/r2/r3原字段，分类阈值及主动买卖口径尚未证明与聚宽一致，禁止直接重命名后发布策略输入。',
                        'backtestExecuted': False}
            atomic(DATA / 'sina-fundflow-manifest.json', manifest)
            if consecutive_failures >= 3:
                raise SystemExit('连续3次失败，已断路并保留成功缓存')
    manifest['status'] = 'raw_pages_collected' if len(collected) == len(codes) and not failures else 'incomplete'
    manifest['totalMissingTradingDates'] = sum(len(row['missingTradingDates']) for row in collected)
    atomic(DATA / 'sina-fundflow-manifest.json', manifest)
    print(json.dumps({key: manifest[key] for key in ['status', 'targetSecurities', 'totalMissingTradingDates']}), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--limit', type=int)
    main(parser.parse_args().limit)
