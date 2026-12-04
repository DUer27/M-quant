"""使用真实小样本定位原公式的数值边界；不生成正式因子或回测收益。"""
import bisect
import json
import sqlite3
from pathlib import Path

import numpy as np
import pandas as pd

from annual_factor_runner import stream_formula
from annual_factor_batch import adjusted_price_frame
from core_backtest_factors import original_formula, FACTOR_NAMES
from prepare_long_backtest import ROOT, read, atomic, digest


def diagnose(day='2023-03-07'):
    base = ROOT/'outputs/long-backtest/pipeline'
    status = sqlite3.connect((base/'working/status-evidence.sqlite').resolve().as_uri()+'?mode=ro', uri=True)
    prices = sqlite3.connect((base/'completion/prices.sqlite').resolve().as_uri()+'?mode=ro', uri=True)
    prices.row_factory = sqlite3.Row
    calendar = [d for d in read(ROOT/'outputs/live-market-data/history-backfill/calendar.json')['dates'] if '2021-12-22' <= d <= day]
    master = {x['code']: x for x in read(base/'security-master.json')['records']}
    codes = [x[0] for x in status.execute("SELECT code FROM status WHERE date=? AND is_st='0' AND trade_status='1' ORDER BY code LIMIT 80", (day,))]
    probes = ('000713', '002013', '920039')
    codes = sorted(set(codes+list(probes)))
    stocks, facts = {}, []
    try:
        for code in codes:
            observed = {x['date']: dict(x) for x in prices.execute('SELECT * FROM prices WHERE code=? AND date<=? ORDER BY date', (code, day))}
            events = read(base/'completion/adjustments'/(code+'.json'))['rows']
            event_days = [x['dividOperateDate'] for x in events]
            def factor(d):
                i = bisect.bisect_right(event_days, d)-1
                return float(events[i]['backAdjustFactor']) if i >= 0 else 1.
            earlier = [r for d, r in observed.items() if d < calendar[0] and r['volume'] > 0]
            previous = earlier[-1] if earlier else None
            bars = []
            for d in calendar:
                if d < master[code]['listed_date']:
                    continue
                raw = observed.get(d)
                state = status.execute('SELECT trade_status FROM status WHERE code=? AND date=?', (code, d)).fetchone()
                if raw and raw['volume'] > 0 and (state is None or state[0] == '1'):
                    bars.append(raw)
                    previous = raw
                else:
                    if previous is None:
                        raise ValueError((code, d, '诊断缺少估值锚点'))
                    close = previous['close']*factor(previous['date'])/factor(d)
                    bars.append({'code': code, 'date': d, **{k: round(close+1e-8, 2) for k in ('open', 'high', 'low', 'close')}, 'volume': 0., 'amount': 0.})
            stocks[code] = {'bars': bars, 'adjustments': events}
            if code in probes:
                facts.append({'code': code, 'date': day, 'last20Volumes': [x['volume'] for x in bars[-20:]],
                              'tradeStatus': status.execute('SELECT trade_status FROM status WHERE code=? AND date=?', (code, day)).fetchone()[0]})
    finally:
        prices.close()
        status.close()
    source = ROOT/'outputs/core-backtest/preparation/formula/original-script.py'
    folder = base/'completion/factor-diagnostics'/day
    prepare, compute, version = stream_formula(folder/'stream', source.read_text(encoding='utf-8-sig'))
    frame = adjusted_price_frame(stocks, day)
    histories = {c: g[['date', 'raw_close', 'raw_volume', 'adjustment_factor']] for c, g in frame.groupby('code')}
    features = prepare(frame)
    actual = compute(features[features['date'] == pd.Timestamp(day)], {pd.Timestamp(day): set(codes)}, histories).set_index('code')
    normalized = frame.copy()
    for code in codes:
        mask = normalized.code == code
        anchor = frame.loc[mask, 'adjustment_factor'].iloc[-1]
        ratio = frame.loc[mask, 'adjustment_factor']/anchor
        for key in ('open', 'high', 'low', 'close'):
            normalized.loc[mask, key] = frame.loc[mask, 'raw_'+key]*ratio
        normalized.loc[mask, 'volume'] = frame.loc[mask, 'raw_volume']/ratio
    original, _ = original_formula(folder/'reference', source.read_text(encoding='utf-8-sig'))
    expected = original(normalized, {pd.Timestamp(day): set(codes)}).set_index('code')
    bad, differences, changed = [], [], []
    for code in codes:
        fields = [k for k in FACTOR_NAMES if not np.isfinite(actual.loc[code, k])]
        if fields:
            bad.append({'code': code, 'undefinedFactors': fields,
                        'originalUndefinedFactors': [k for k in FACTOR_NAMES if not np.isfinite(expected.loc[code, k])]})
        for key in FACTOR_NAMES:
            a, e = actual.loc[code, key], expected.loc[code, key]
            if np.isfinite(a) and np.isfinite(e):
                differences.append(abs(a-e))
                if abs(a-e) > 1e-8:
                    changed.append({'code': code, 'factor': key, 'actual': float(a), 'expected': float(e)})
    report = {'date': day, 'sampleSecurities': len(codes), 'invalidRows': bad, 'facts': facts,
              'maximumFiniteDifference': max(differences), 'changedSamples': changed[:12], 'sourceSha256': digest(source),
              'scope': '真实行情边界诊断；非全A回测结果'}
    atomic(folder/'diagnosis.json', report)
    return report


if __name__ == '__main__':
    print(json.dumps(diagnose(), ensure_ascii=True))
