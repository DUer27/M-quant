"""构建两条独立的新浪滞后一日研究快照。只读行情与原始资金，发布须另行验收。"""
from __future__ import annotations

from collections import deque
from contextlib import closing
from datetime import datetime, timezone
import gc
import json
import math
from pathlib import Path
import sqlite3

import numpy as np
import pandas as pd

import assemble_three_year_verified_flow as assembly
import prepare_three_year_jq_inputs as jq
import prepare_verified_flow_factors as formulas
from strategy_pool_history import ROOT, read, sha256

require = jq.require
AUDIT = ROOT / 'outputs/audits/sina-research-v1'
PROVIDER = 'Sina.MoneyFlow.ssl_qsfx_lscjfb'
VARIANT = 'sina_order_flow_lag1_research_v1'
RESEARCH = {formulas.CAPITAL: 'capital_follow_sina_research_v1',
            formulas.KLINE: 'money_flow_kline_confirmation_sina_research_v1'}
GAP = '2024-07-16'
WINDOWS = {'2024-07-16': 300, '2024-07-17': 300, '2024-07-18': 300, '2024-07-19': 299,
           '2024-07-22': 299, '2024-08-02': 1, '2024-08-05': 1}
SKIP = 'sina_incomplete_five_day_window'
POLICY = ('新浪资金流独立研究版。r0_net 超大单与 r1_net 大单相加定义研究主力，r3_net 散单作为最小档。'
          '净额元转万元，净占比为分档净额除以新浪四档成交额之和乘100。沪深300历史成分，观察日以前含当日的'
          '5个个股交易日资金及20日量价预热。资金缺失影响任何成员时跳过整次观察，不填值、不清仓。'
          '假设观察日后的第1个交易日18:30才可使用，第2个交易日开盘执行。未验证实际发布时间或历史修订，'
          '独立研究用途，不代表原聚宽策略。')
DB_HASH = 'ca86c50a44e35a35a0899ace4f0fc56904611c2b0f8d6fd754d0e5f965f0b949'
JS = ROOT / 'outputs/audits/three-year-data-fill-20261213/free-source-round2-sina-flow-js.response'
JS_HASH = '2f992f42ff7b8835d29c8684f02ae1fc3be2874a56e69480e3614f20a87b40a5'


def convert(values):
    """各档用相同供应商分母，保留新浪自己的方向与净额。"""
    numbers = [float(x) for x in values]
    gross, net, declared = numbers[:4], numbers[4:8], numbers[8]
    total = sum(gross)
    require(len(numbers) == 9 and all(math.isfinite(x) for x in numbers) and total > 0
            and all(0 <= x and abs(y) <= x + .001 for x, y in zip(gross, net))
            and abs(sum(net)-declared) < .01, '新浪四档金额或净额对账失败')
    return tuple(value for amount in (net[0]+net[1], net[0], net[1], net[3])
                 for value in (amount/10000, amount*100/total))


def source(needed):
    proof = formulas.AUDIT / 'coverage.json'
    review = read(proof)
    require(review['provider'] == 'Sina' and review['netAmountUnit'] == 'CNY'
            and review['artifacts'][0]['sha256'] == DB_HASH and sha256(JS) == JS_HASH,
            '新浪原始库或字段定义不再匹配')
    path = formulas.checked(ROOT, review['artifacts'][0])
    rows = []
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro', uri=True)) as db:
        require(db.execute('PRAGMA quick_check').fetchone()[0]=='ok', '新浪原始库读取失败')
        query = """SELECT date,code,valid,r0,r1,r2,r3,r0_net,r1_net,r2_net,r3_net,netamount FROM raw_flow
                   WHERE date BETWEEN '2022-12-27' AND '2025-12-31' ORDER BY code,date"""
        for d, c, ok, *amounts in db.execute(query):
            if (d,c) in needed:
                require(ok == 1, f'{d} {c} 当前原始资金流无效')
                rows.append((d,c,*convert(amounts)))
    frame = pd.DataFrame.from_records(rows,columns=formulas.KEY+formulas.FLOW)
    missing = needed - {(r[0],r[1]) for r in rows}
    require(len(rows)==219032 and len(missing)==300 and {d for d,c in missing}=={GAP}
            and not frame.duplicated(formulas.KEY).any(), '缺口清单有变化，请复核新日期')
    refs = [jq.ref(p) for p in (proof,path,JS,Path(__file__),Path(assembly.__file__),
            Path(formulas.__file__),Path(jq.__file__),assembly.NEEDED)]
    refs += [read(assembly.NEEDED)['output']]
    return frame, missing, refs


def affected(core, active, needed, missing):
    """逐个个股日历检查，禁止用缺口前第六天挤入五日窗口。"""
    bad = {}
    for code in core['stocks']:
        recent = deque(maxlen=5)
        for day in core['calendar']:
            if day < core['warmup']:
                continue
            row = core['bars'].get((day,code))
            if not row or row['tradestatus'] not in ('1','0'):
                recent.clear()
            elif row['tradestatus'] == '1':
                recent.append((day,code))
            if code not in active.get(day,()):
                continue
            require(len(recent)==5 and all(k in needed for k in recent),'个股交易日或预热不完整')
            if any(k in missing for k in recent):
                bad.setdefault(day,[]).append(code)
    return {d:sorted(names) for d,names in sorted(bad.items())}


def compute(core, price_keys, active, raw, bad):
    days = core['days']
    dates = {}
    for day in days[:-1]:
        if day in bad:
            continue
        eligible = sorted(c for c in active[day] if not jq.market_reason(core['bars'][day,c]))
        require(len(eligible)>=80, day+' 可选样本不足')
        dates[pd.Timestamp(day)] = eligible
    # 原始库按交易记录滚动。所有触及缺口的观察日都已剔除，停牌不占位。
    codes = sorted(core['stocks'])
    scopes = {k:formulas.original(k) for k in RESEARCH}
    shared = scopes[formulas.CAPITAL]
    shared.update(PRICE_START=pd.Timestamp(core['warmup']), END_LIMIT=pd.Timestamp(days[-1]))
    shared['get_money_flow'] = lambda batch, **_: raw.loc[raw.code.isin(batch)]
    flow = shared['fetch_money_flow'](codes)
    valuations = jq.load_valuations()
    prices = pd.DataFrame.from_records(assembly.prices(core,price_keys,active,valuations),
                            columns=formulas.KEY+formulas.PRICES+formulas.VALUES)
    del valuations
    prices['date'] = pd.to_datetime(prices['date'])
    env = {'price':prices[formulas.KEY+formulas.PRICES], 'np':np}
    exec(shared['price_features'],env)
    price = env['price']
    values = prices[formulas.KEY+formulas.VALUES]
    expected = pd.MultiIndex.from_tuples([(d,c) for d,cs in dates.items() for c in cs],names=formulas.KEY)
    checks = [(price,['change_pct','volume_ratio']),(values,formulas.VALUES),
              (flow,formulas.FLOW+['main_pct_2d','main_pct_5d','main_amount_5d','main_positive_5d','xl_pct_5d'])]
    for df, cols in checks:
        selected = df.set_index(formulas.KEY).reindex(expected)[cols]
        require(np.isfinite(selected).all().all(),'存在影响因子的空值或无穷值')
    results = {}
    for name, scope in scopes.items():
        scope.update(FACTOR_START=min(dates), PRICE_START=prices.date.min(), END_LIMIT=prices.date.max())
        # 分月只切已完成预热的截面，避免反复扫描全期。使用原始指纹固定的函数，不加载未来收益。
        chunks=[]
        for month in sorted({d.strftime('%Y-%m') for d in dates}):
            subset={d:cs for d,cs in dates.items() if d.strftime('%Y-%m')==month}
            def sliced(df):
                return df.loc[df.date.isin(subset)].copy()
            scope.update(build_price_base=lambda:(sliced(price),subset,list(subset),codes),
                         fetch_money_flow=lambda _:sliced(flow),fetch_fundamentals_for_days=lambda _:sliced(values))
            chunk, meta = scope['build_factor_table']()
            require(not any('future' in key for key in chunk), '未来收益标签进入样本')
            chunks.append(chunk[formulas.KEY+list(meta['factor_weights'])])
        table = pd.concat(chunks).set_index(formulas.KEY).sort_index()
        require(table.index.equals(expected) and np.isfinite(table).all().all(),name+' 可用截面不完整')
        results[name]=table
        print(name,len(table),'行因子已生成',flush=True)
    first = results[formulas.CAPITAL]
    pd.testing.assert_frame_equal(first,results[formulas.KLINE][first.columns],check_exact=True)
    return results

def build_snapshot(core, parent, table, refs, windows, directory):
    sid = RESEARCH[parent]
    formula, version = formulas.FORMULAS[parent]
    require(sha256(formula)==version,'原始策略公式已变化')
    sources=jq.checked([*refs,jq.ref(formula)])
    proof=dict(verified=True,sourceFiles=sources,provider=PROVIDER,researchOnly=True,
               publicationTimeVerified=False,lagTradingDays=1,gapDate=GAP,gapWindows=windows,
               verifiedScope='historical_source_identity_and_coverage',classification='Sina gross buckets',
               denominator='r0+r1+r2+r3',units='net_amount in CNY 10000, net_pct in percent',
               joinQuantEquivalenceVerified=False, originalId=parent)
    metadata=dict(schema='pool-backtest-snapshot.v1',strategyId=sid,variant=VARIANT,
                  universe=core['universe'],period=core['period'],calendar=core['calendar'],stocks=core['stocks'],
                  benchmark=core['benchmark'],factorWarmupStart=core['warmup'],sourceScriptSha256=version,
                  sourcePolicy=POLICY,sourceFiles=core['sources']+sources,inputEvidence={'sinaResearchFlow':proof},
                  createdAt=datetime.now(timezone.utc).isoformat())
    folder=directory/'outputs/pool-backtest/inputs'/sid
    folder.mkdir(parents=True,exist_ok=False)
    draft=folder/'draft.tmp'
    # 每次只序列化一个截面。大行情表按股票写出，降低峰值内存。
    def dump(value):
        return json.dumps(value,ensure_ascii=False,separators=(',',':'),allow_nan=False)
    with draft.open('x',encoding='utf8',newline='') as handle:
        handle.write('{')
        for key,val in metadata.items():
            handle.write(dump(key)+':')
            if key=='stocks':
                handle.write('{')
                for i,(code,stock) in enumerate(sorted(val.items())):
                    handle.write((',' if i else '')+dump(code)+':'+dump(stock))
                handle.write('}')
            else:
                handle.write(dump(val))
            handle.write(',')
        handle.write('"factorSnapshots":{')
        for i,d in enumerate(core['days']):
            next_day=core['days'][i+1] if i+1<len(core['days']) else None
            cut=next_day+'T18:30:00+08:00' if next_day else None
            members=core['members'][d]
            section=dict(observationDate=d,decisionDate=next_day,asOf=cut,sourceVersion=version,
                         membershipSource='中证历史成分调整公告及证券身份映射',
                         membershipAvailableAt=max(core['memberships'][d]['versionDates'])+'T15:00:00+08:00',
                         members=members,rows=[],excluded=[])
            if d in windows or not next_day:
                reason=SKIP if d in windows else 'no_next_decision_session'
                section.update(skipReason=reason,missingCount=windows.get(d,0),
                               excluded=[dict(code=c,reason=reason) for c in members])
            else:
                frame=table.loc[pd.Timestamp(d)]
                for code,*nums in frame.itertuples(name=None):
                    bar=core['bars'][d,code]
                    values=dict(zip(table.columns,nums,strict=True))
                    values.update(close=bar['close'],money=bar['amount'])
                    section['rows'].append(dict(code=code,dataAsOf=d+'T15:00:00+08:00',availableAt=cut,values=values))
                for code in members:
                    reason=jq.market_reason(core['bars'][d,code])
                    if reason:
                        section['excluded'].append(dict(code=code,reason=reason))
            require(sorted(r['code'] for r in section['rows']+section['excluded'])==members,d+' 历史成分错配')
            handle.write((',' if i else '')+dump(d)+':'+dump(section))
        handle.write('}}')
    checksum=sha256(draft)
    draft.rename(folder/(checksum+'.json'))
    manifest=dict(strategyId=sid,snapshotId=checksum,period=core['period'],stocks=len(core['stocks']),
                  factorDates=len(core['days']),variant=VARIANT,createdAt=metadata['createdAt'])
    with (folder/'latest.json').open('x',encoding='utf8') as f:
        json.dump(manifest,f,ensure_ascii=False,indent=2)
    print('已暂存',sid,checksum,flush=True)
    return manifest


def main():
    import argparse
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--staging',type=Path,default=AUDIT/'staging')
    directory=parser.parse_args().staging.resolve()
    require(directory.is_relative_to(AUDIT.resolve()) and not directory.exists(),'请选择研究审计目录下的新暂存目录')
    core=jq.market()
    price_keys,needed,active=assembly.required_keys(core)
    assembly.confirm_keys(needed)
    raw,missing,refs=source(needed)
    bad=affected(core,active,needed,missing)
    windows={d:len(v) for d,v in bad.items()}
    require(windows==WINDOWS,'缺口影响窗口与预检不符')
    print('检查通过',len(raw),'条新浪原始记录，缺失影响',windows,flush=True)
    tables=compute(core,price_keys,active,raw,bad)
    del raw,price_keys,needed,active
    gc.collect()
    directory.mkdir(parents=True,exist_ok=False)
    summary=dict(researchOnly=True,provider=PROVIDER,variant=VARIANT,policy=POLICY,
                 originalInputsChanged=False,backtestExecuted=False,flowMissing=sorted(missing),
                 affected=bad,tradingDays=len(core['days']),fullFactorDates=len(core['days'])-len(windows)-1,
                 lagTradingDays=1,publicationTimeVerified=False,
                 sourceCount=219032,requiredCount=219332)
    audit=directory/'evidence.json'
    with audit.open('x',encoding='utf8') as f:
        json.dump(summary,f,ensure_ascii=False,indent=2)
    for original_id,table in tables.items():
        build_snapshot(core,original_id,table,[*refs,jq.ref(audit)],windows,directory)


if __name__=='__main__':
    main()
