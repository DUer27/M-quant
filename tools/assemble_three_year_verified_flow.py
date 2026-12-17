"""将已独立核验的真实逐日资金流与项目年度行情、股本估值拼成统一输入。

--source 指向来源清单。data 和 review 均为 {"file": "相对路径", "sha256": "..."}。
data CSV 仅含 date、code、availableAt 和 prepare_verified_flow_factors.FLOW 八列。
review JSON 需有 provider、dataSha256、FLOW_RULES 各项、classificationEvidence、
availabilityEvidence 两份独立证据引用（相对来源清单）。后者应核实每条可见时间。
聚宽原接口另须 earlyPublicationVerified=true 及早于18:30的实际可见凭据。
--output 必须是新目录。只产生统一输入，不发布快照或执行账户回测。
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import shutil
import tempfile
from collections import defaultdict
from datetime import datetime, timezone, timedelta
from pathlib import Path

import pandas as pd
import numpy as np

import prepare_three_year_jq_inputs as jq
import prepare_verified_flow_factors as flow
from strategy_pool_history import ROOT, read, sha256

ZONE = timezone(timedelta(hours=8))
RAW = flow.KEY + ['availableAt'] + flow.FLOW
FLOW_RULES = {k: v for k, v in flow.CHECKS.items() if k not in ('moneyUnit', 'priceBasis', 'turnoverUnit')}
NEEDED = ROOT / 'outputs/audits/finish16-20261214/flow-search/requirements.json'
require = jq.require


def source_data(path):
    manifest = read(path)
    source, review_path = [flow.checked(path.parent, manifest[k]) for k in ('data', 'review')]
    review = read(review_path)
    name = review.get('provider')
    require(isinstance(name, str) and name.strip() and not any(
        k in name.lower() for k in ('synthetic', 'sina', 'fixture', 'test', '新浪', '模拟')), '测试或异口径来源')
    require(review.get('dataSha256') == manifest['data']['sha256'], '核验与原始资金文件不匹配')
    for k, v in FLOW_RULES.items():
        require(type(review.get(k)) is type(v) and review[k] == v, '口径不符 ' + k)
    if 'joinquant' in name.lower() or '聚宽' in name or 'jqdata' in name.lower():
        require(review.get('earlyPublicationVerified') is True, '聚宽原版20:00更新，缺少逐日提前可见证据')
    docs = {'rawSource': source, 'originalReview': review_path}
    for key in ('classificationEvidence', 'availabilityEvidence'):
        docs[key] = flow.checked(path.parent, review[key])
        require(review[key]['sha256'] not in (manifest['data']['sha256'], manifest['review']['sha256']),
                '核验证据不能是资金流或核验清单本身')
    frame = pd.read_csv(source, dtype=str, keep_default_na=False, index_col=False)
    require(not frame.empty and set(frame.columns) == set(RAW), '原始资金列不符')
    require(not frame.duplicated(flow.KEY).any() and frame.code.str.fullmatch('[0-9]{6}').all(),
            '证券代码无效或日期重复')
    require(frame.date.str.fullmatch(r'\d{4}-\d\d-\d\d').all(), '日期格式错误')
    require(frame.availableAt.str.fullmatch(r'\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)').all(),
            '可见时间缺少日期、时分秒或时区')
    observed = pd.to_datetime(frame.availableAt, utc=True, format='ISO8601')
    offset = observed - pd.to_datetime(frame.date + 'T00:00:00+08:00', utc=True)
    require(offset.between(pd.Timedelta(hours=15), pd.Timedelta(hours=18, minutes=30)).all(),
            '可见时间不在收盘至18:30内')
    frame['availableAt'] = observed
    for k in flow.FLOW:
        frame[k] = pd.to_numeric(frame[k], errors='raise')
    require(np.isfinite(frame[flow.FLOW]).all().all(), '资金流缺失或非有限值')
    return frame.set_index(flow.KEY), docs, review, manifest


def required_keys(core):
    days = [day for day in core['calendar'] if day >= core['warmup']]
    members = {d: set(codes) for d, codes in core['members'].items()}
    statuses = defaultdict(dict)
    for (d, c), row in core['bars'].items():
        statuses[c][d] = row['tradestatus']
    return flow.expected_observations(days, members, statuses)


def confirm_keys(keys):
    info = read(NEEDED)
    path = flow.checked(ROOT, info['output'])
    with path.open(encoding='utf-8', newline='') as stream:
        pairs = {(r['date'], r['code']) for r in csv.DictReader(stream)}
    require(pairs == keys and len(keys) == info['requiredRows'] == 219332,
            '历史身份、停牌或预热与核定清单不一致')


def prices(core, required, active, valuations):
    """按当时累计复权系数构建前复权等价比例。成交金额始终为实际元。"""
    by_code = defaultdict(list)
    for d, c in required:
        by_code[c].append(d)
    for code, days in sorted(by_code.items()):
        events = sorted(core['stocks'][code]['adjustments'], key=lambda a: a['dividOperateDate'])
        i, factor, previous = 0, 1., ''
        for day in sorted(days):
            deadline = datetime.fromisoformat(day + 'T18:30:00+08:00')
            while i < len(events) and events[i]['dividOperateDate'] <= day:
                event = events[i]
                event_date = event['dividOperateDate']
                known = datetime.fromisoformat(event['availableAt'])
                require(known.tzinfo is not None and known <= deadline and event_date > previous,
                        f'{code}调整事件重复或尚不可见')
                factor = float(event['backAdjustFactor'])
                require(math.isfinite(factor) and factor > 0, '复权因子无效')
                previous = event_date
                i += 1
            bar = core['bars'][day, code]
            require(bar['tradestatus'] == '1' and bar['adjustflag'] == '3', '非交易日或非原价日线')
            # 同一日横截面仅用日涨跌幅、K线比例和20日量比。按决策日作前复权时，
            # 价格统一除以 F_t、量统一乘 F_t 的常数会在各比例内约去。
            ohlc = [bar[k] * factor for k in ('open', 'high', 'low', 'close')]
            cap, turn = (jq.valuations_for(valuations, day, code) if code in active.get(day, ())
                         else (None, None))
            yield [day, code, *ohlc, bar['volume'] / factor, bar['amount'], turn, cap]


def assemble_frame(raw, core, valuations, keys):
    required, needed, active = keys
    missing = needed.difference(raw.index)
    require(not missing, f'应交易日资金流或预热缺失 {len(missing)} 条，首缺 {min(missing, default=None)}')
    market = pd.DataFrame(prices(core, required, active, valuations),
                          columns=flow.KEY + flow.PRICES + flow.VALUES).set_index(flow.KEY)
    combined = market.join(raw.loc[sorted(needed)], how='left', validate='one_to_one').reset_index()
    require(len(combined) == len(required) and combined.availableAt.notna().sum() == len(needed),
            '统一表拼接后数量异常')
    # 纯日线预热日不填资金。统一表的可见时点取项目核验行情和资金中的较晚者，
    # 资金实际可见时间另存原始证据。18:30仅用于行情的重建上限，不作资金可见证据。
    upper = pd.to_datetime(combined.date + 'T18:30:00+08:00', utc=True)
    require((combined.availableAt.isna() | (combined.availableAt <= upper)).all(), '资金发布时间晚于决策')
    combined['availableAt'] = combined.date + 'T18:30:00+08:00'
    return combined[flow.KEY + flow.PRICES + flow.VALUES + flow.FLOW + ['availableAt']]


def relative(path):
    return {'file': path.name, 'sha256': sha256(path)}


def record(path, obj):
    with path.open('x', encoding='utf-8') as stream:
        json.dump(obj, stream, ensure_ascii=False, indent=2, allow_nan=False)
    return relative(path)


def assemble(source, output):
    require(not output.exists(), '输出目录已存在，拒绝覆盖')
    raw, docs, proof, manifest = source_data(source)
    core = jq.market()
    keys = required_keys(core)
    confirm_keys(keys[1])
    table = assemble_frame(raw, core, jq.load_valuations(), keys)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as container:
        stage = Path(container) / 'bundle'
        stage.mkdir()
        refs = {}
        for k, path in docs.items():
            dest = stage / (k + path.suffix)
            shutil.copyfile(path, dest)
            ref = relative(dest)
            expected = manifest['data'] if k == 'rawSource' else manifest['review'] if k == 'originalReview' else proof[k]
            require(ref['sha256'] == expected['sha256'], '来源在处理期间变动')
            refs[k] = ref
        refs['marketEvidence'] = record(stage / 'market.json', {
            'sources': core['sources'], 'scripts': [jq.ref(Path(__file__)), jq.ref(Path(jq.__file__)),
                                                  jq.ref(Path(flow.__file__)), jq.ref(NEEDED)],
            'prices': '仅供比例型因子。按生效日已可见的累计因子乘原价、除成交量，成交金额原值。',
            'timing': '统一表使用项目重建行情上限18:30。按行真实资金可见时间见rawSource。',
            'priceRows': len(table), 'flowRows': len(keys[1]), 'originalReview': refs['originalReview']})
        out = stage / 'data.csv'
        table.to_csv(out, index=False)
        info = relative(out)
        review = record(stage / 'review.json', {**flow.CHECKS, **refs, 'provider': proof['provider'],
                        'earlyPublicationVerified': proof.get('earlyPublicationVerified') is True,
                        'dataSha256': info['sha256']})
        result = stage / 'manifest.json'
        record(result, {'data': info, 'review': review})
        reread = flow.load_verified(result)
        require(len(reread) == len(table) and len(reread[flow.FLOW].dropna()) == len(keys[1]),
                '统一资金输入回读核验失败')
        stage.rename(output)
    return output / 'manifest.json'


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    require(args.output.resolve().is_relative_to(ROOT), '输出应在项目内，供后续证据归档')
    print(assemble(args.source.resolve(), args.output.resolve()))
