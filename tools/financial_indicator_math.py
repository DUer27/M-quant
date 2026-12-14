"""按聚宽 indicator 公开定义重建单季度候选值。日期、原件版本和行业适用性由上游核验。

口径来源 https://www.joinquant.com/help/api/help?name=Stock#财务指标数据
文档和字段摘录见 outputs/audits/phase12-20261214/financial-defs/indicator-definitions.json。
金额为人民币元，股数为股。EPS 为元/股，其余七项为百分数。未核对供应商逐值一致性。
"""
from __future__ import annotations

import gzip
import hashlib
import json
import math
import re
from collections import defaultdict
from datetime import date
from pathlib import Path


INDICATOR_FIELDS = ('roe', 'roa', 'net_profit_margin', 'gross_profit_margin',
                    'inc_total_revenue_year_on_year', 'inc_net_profit_year_on_year',
                    'eps', 'ocf_to_revenue')
FLOW_FIELDS = ('total_revenue', 'operating_revenue', 'operating_cost',
               'total_net_profit', 'parent_net_profit', 'net_cash_operate')


def _number(x):
    if isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x):
        return x
    return None


def _delta(a, b):
    return _number(a - b) if a is not None and b is not None else None


def _ratio(a, b, scale=100):
    return _number(a / b * scale) if a is not None and b else None


def _period(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9]{4}Q[1-4]', value):
        return None
    return int(value[:4]) * 4 + int(value[-1]) - 1


def _related(report, offset, base):
    if not report or _period(report.get('period')) != base - offset:
        return {}
    return report


def _flows(report, previous):
    # 仅拆分累计流量。余额、比率、每股指标均不作差。
    values = {key: _number(report.get(key)) for key in FLOW_FIELDS}
    if report and report['period'].endswith('Q1'):
        return values
    return {key: _delta(value, _number(previous.get(key))) for key, value in values.items()}


def _average(current, previous, field):
    a, b = _number(current.get(field)), _number(previous.get(field))
    return _number((a + b) / 2) if a is not None and b is not None else None


def _eps(current, parent_profit):
    # 期末普通股数与实收资本金额的量纲不同，不假设股票面值为一元。
    shares = _number(current.get('quarter_end_shares'))
    if shares is None:
        par = _number(current.get('share_par_value'))
        if par and par > 0:
            shares = _ratio(_number(current.get('paid_in_capital')), par, 1)
    result = _ratio(parent_profit, shares, 1) if shares and shares > 0 else None
    # 单季基本 EPS 的分母为加权平均股数，禁止直接替代聚宽摊薄 EPS。
    if result is None and current.get('quarter_eps_verified') is True:
        return _number(current.get('quarter_eps'))
    return result


def financial_indicators(current, previous, prior_year, prior_previous):
    """输入同一股票、同一决策日可见的本期、上期、上年同期和上年同期前一季的累计表。

    现金流、利润表均为年初至报告期末累计数。Q1 的期初余额取上年末。
    缺项只影响依赖它的指标。不得以较早的非连续季度代替缺报。
    """
    period = _period((current or {}).get('period'))
    if period is None:
        return dict.fromkeys(INDICATOR_FIELDS)
    previous = _related(previous, 1, period)
    prior_year = _related(prior_year, 4, period)
    prior_previous = _related(prior_previous, 5, period)
    q = _flows(current, previous)
    y = _flows(prior_year, prior_previous)
    sales, profit, parent = q['operating_revenue'], q['total_net_profit'], q['parent_net_profit']
    base_revenue, base_profit = y['total_revenue'], y['total_net_profit']
    # 聚宽明确指定净利润同比使用上年同期绝对值。对营业总收入负基数保留缺失。
    return {
        'roe': _ratio(parent, _average(current, previous, 'parent_equity')),
        'roa': _ratio(profit, _average(current, previous, 'total_assets')),
        'net_profit_margin': _ratio(profit, sales),
        'gross_profit_margin': _ratio(_delta(sales, q['operating_cost']), sales),
        'inc_total_revenue_year_on_year': _ratio(_delta(q['total_revenue'], base_revenue), base_revenue)
        if base_revenue and base_revenue > 0 else None,
        'inc_net_profit_year_on_year': _ratio(_delta(profit, base_profit), abs(base_profit))
        if base_profit else None,
        'eps': _eps(current, parent),
        'ocf_to_revenue': _ratio(q['net_cash_operate'], sales),
    }


def load_share_history(data_path):
    """只读核对并载入已有的东方财富历史总股本批次。保留原行和压缩页的散列。"""
    if __package__:
        from .strategy_pool_history import read, sha256, symbol_aliases
    else:
        from strategy_pool_history import read, sha256, symbol_aliases

    data_path = Path(data_path)
    batches = read(data_path / 'financial-equity-batches.json')['batches']
    folder = data_path / 'raw/financials/equity/2021-01-01_2025-12-31'
    manifests = sorted(folder.glob('batch-*/manifest.json'))
    if len(manifests) != len(batches) or not manifests:
        raise ValueError('股本原始批次缺失')
    aliases = symbol_aliases()
    histories = defaultdict(list)
    for file, batch in zip(manifests, batches):
        manifest = read(file)
        if (manifest['status'] != 'complete_source_pagination' or manifest['reportName'] != 'RPT_F10_EH_EQUITY'
                or len(manifest['sources']) != batch['pages']
                or sum(page['rows'] for page in manifest['sources']) != batch['rows']):
            raise ValueError(f'股本来源页数或行数不符 {file}')
        for source in manifest['sources']:
            path = data_path / source['file']
            if sha256(path) != source['sha256']:
                raise ValueError(f'股本原始页指纹改变 {path}')
            with gzip.open(path, 'rt', encoding='utf-8') as stream:
                rows = json.load(stream)['response']['result']['data']
            if len(rows) != source['rows']:
                raise ValueError(f'股本原始页记录数不符 {path}')
            for row in rows:
                if not row.get('NOTICE_DATE') or not row.get('END_DATE'):
                    continue
                code = row['SECURITY_CODE']
                effective = date.fromisoformat(row['END_DATE'][:10]).isoformat()
                published = date.fromisoformat(row['NOTICE_DATE'][:10]).isoformat()
                row_sha = hashlib.sha256(json.dumps(row, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
                histories[aliases.get(code, code)].append({
                    'effective': effective, 'published': published, 'shares': _number(row['TOTAL_SHARES']),
                    'rowSha256': row_sha, 'file': source['file'], 'sha256': source['sha256'],
                })
    reviews = data_path / 'derived/cninfo-pit/supplements/quarter-shares.json'
    if reviews.exists():
        review_hash = sha256(reviews)
        basis = read(reviews)
        if (basis['schema'] != 'mquant-report-end-share-review.v1'
                or basis['scriptSha256'] != sha256(Path(__file__).with_name('verify_cninfo_quarter_shares.py'))):
            raise ValueError('季末股数复核脚本版本不符')
        for review in basis['records']:
            for doc in (review['report'], review['reference']):
                if sha256(data_path.parents[1] / doc['file']) != doc['sha256'] or doc['publishedDate'] > review['published']:
                    raise ValueError('季末股数原件指纹或时间不符')
            if (review['period'] != review['report']['period'] or review['published'] != review['report']['publishedDate']
                    or review['shares'] != float(review['report']['line'].split()[1].replace(',', ''))):
                raise ValueError('季末股数复核与报表不符')
            histories[review['code']].append(dict(review, effective=_quarter_end(review['period']),
                                                  reviewSha256=review_hash))
    for old, new in aliases.items():
        if new in histories:
            histories[old] = histories[new]
    return dict(histories)


def _quarter_end(period):
    return period[:4] + ('-03-31', '-06-30', '-09-30', '-12-31')[int(period[-1]) - 1]


def lookup_quarter_shares(histories, code, period, published_date):
    """仅取报告期末已经生效且财报披露时已经公布的股本。相同生效/公告日多值拒绝选取。"""
    if _period(period) is None or not published_date:
        return {}
    end = _quarter_end(period)
    as_of = date.fromisoformat(published_date[:10]).isoformat()
    if as_of < end:
        return {}
    events = [e for e in histories.get(code, ()) if e['effective'] <= end and e['published'] <= as_of
              and e.get('period', period) == period]
    if not events:
        return {}
    last = max((e['effective'], e['published']) for e in events)
    candidates = [e for e in events if (e['effective'], e['published']) == last]
    values = {e['shares'] for e in candidates}
    if len(values) != 1:
        return {}
    shares = _number(values.pop())
    if not shares or shares <= 0 or not float(shares).is_integer():
        return {}
    return {'quarter_end_shares': shares, 'quarter_share_source': dict(candidates[0])}
