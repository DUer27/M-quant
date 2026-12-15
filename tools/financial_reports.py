"""Isolated AKShare worker. Capture original responses before SDK column deduplication."""
import hashlib
import json
import re
import sys
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, getcontext
from pathlib import Path

getcontext().prec = 64
EM_METADATA = set(('SECUCODE SECURITY_CODE SECURITY_NAME_ABBR SECURITY_TYPE_CODE ORG_TYPE ORG_CODE REPORT_DATE '
                   'REPORT_TYPE REPORT_YEAR REPORT_DATE_NAME NOTICE_DATE UPDATE_DATE CURRENCY IS_BZ SEASON_LABEL').split())
TASKS = dict(balance='资产负债表', income='利润表', cash='现金流量表', period='按报告期', quarter='按单季度')
SINA = dict(balance='fzb', income='lrb', cash='llb')
ZONE = timezone(timedelta(hours=8))
QUARTERS = ['03-31', '06-30', '09-30', '12-31']
CENT = Decimal('0.01')
UNITS = dict.fromkeys('资产总计 负债合计 股东权益 经营现金流净额 累计营收 累计归母净利润 单季营收 单季归母净利润'.split(), '元')
UNITS.update({'基本每股收益': '元/股', '加权净资产收益率': '%', '单季摊薄净资产收益率': '%'})


class QualityError(ValueError):
    pass


def stamp():
    return datetime.now(ZONE).isoformat(timespec='seconds')


def day(value):
    value = str(value)
    if re.fullmatch(r'\d{8}|\d{4}-\d{2}-\d{2}(?: 00:00:00)?', value):
        try:
            return datetime.strptime(value.split(' ')[0].replace('-', ''), '%Y%m%d').date().isoformat()
        except ValueError:
            pass
    return None


def empty(value):
    return value is None or str(value).strip() in ('', '-', '--', '—', 'N/A', 'null')


def numeric(value):
    if empty(value):
        return None
    try:
        n = Decimal(str(value).strip())
        if n.is_finite() and n.adjusted() <= 30 and n.as_tuple().exponent >= -30:
            return n
    except InvalidOperation:
        pass
    raise QualityError('无法识别数值或单位')


def loads(raw):
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise QualityError('响应含重复 JSON 键，无法确定字段或报告期')
        return obj
    return json.loads(raw, object_pairs_hook=unique, parse_float=Decimal)


def symbol(code):
    return code + ('.SH' if code.startswith('6') else '.SZ')


def index_response(code, task, response):
    result = response['result']
    rows = {}
    if task in SINA:
        data = result['data']
        entries = data['report_list']
        dates = [x['date_value'] for x in data['report_date']]
        if len(entries) != int(data['report_count']) or len(entries) != len(dates) or set(dates) != set(entries):
            raise QualityError('新浪报告期清单不完整或重复')
        for key, report in entries.items():
            if not report['data'] or any(x['item_source'] != SINA[task] for x in report['data']):
                raise QualityError('新浪报表类型不符或为空')
            rows[day(key)] = report
        count = len(entries)
    else:
        count = int(result['count'])
        if int(result['pages']) != 1 or len(result['data']) != count:
            raise QualityError('东财返回分页或条数不全')
        for row in result['data']:
            if row['SECUCODE'] != symbol(code) or row['SECURITY_CODE'] != code:
                raise QualityError('东财返回证券不符')
            rows[day(row['REPORT_DATE'])] = row
    if not rows or len(rows) != count or None in rows:
        raise QualityError('报告期无效、重复或为空')
    return rows


def clean_statement(task, row, audit):
    groups = defaultdict(list)
    invalid = set()
    for pos, item in enumerate(row.get('data', []), 1):
        title = item['item_title'].strip()
        if not title:
            raise QualityError('新浪字段名缺失')
        try:
            if item.get('item_unit') not in (None, '', '元/股' if '每股' in title else '元'):
                raise QualityError('字段单位异常')
            val = numeric(item.get('item_value'))
        except QualityError:
            val = None
            invalid.add(title)
            audit['warnings'].append(f'{TASKS[task]} · {title} 数值或单位异常，已隔离')
        groups[title].append(dict(id=item['item_field'], position=pos, value=val))
    clean = {}
    for title, entries in groups.items():
        values = {x['value'] for x in entries if x['value'] is not None}
        if not values and not any(x['id'] for x in entries):
            continue  # category headers
        conflict = len(values) > 1 or title in invalid
        clean[title] = None if conflict else next(iter(values), None)
        if len(entries) > 1:
            action = ('隔离' if conflict else '全空' if not values else
                      '恢复' if entries[0]['value'] is None else '合并')
            audit['duplicates'].append(dict(table=task, field=title, action=action, entries=entries))
    return clean


def compare(audit, label, left, right, source, required=True):
    delta = None if left is None or right is None else left - right
    reason = None
    if delta is None:
        reason = '缺值'
    elif abs(delta) > CENT:
        reason = '差异'
        small, large = sorted([abs(left), abs(right)])
        if small and left * right > 0:
            for scale in (10, 100, 1000, 10000, 1000000, 100000000):
                if abs(large - small * scale) <= max(CENT, large * Decimal('0.0001')):
                    reason = f'疑似单位或口径异常（约 {scale} 倍）'
                    break
    audit['checks'].append(dict(field=label, source=source, left=left, right=right, delta=delta, reason=reason))
    if reason:
        audit['errors' if required else 'warnings'].append(label + ' · ' + reason)
    return reason is None


def first(fields, *keys):
    # Only use a fallback for a different industry template, never for a conflicted value.
    return next((fields[k] for k in keys if k in fields), None)


def verify(date, series, today):
    audit = dict(date=date, errors=[], warnings=[], duplicates=[], checks=[], missing={}, notices={})
    errors = audit['errors']
    rows = {t: series.get(t, {}).get(date, {}) for t in TASKS}
    for task, row in rows.items():
        if not row:
            errors.append(TASKS[task] + '缺表')
            continue
        if task in SINA and row.get('rType') != '合并期末':
            errors.append(TASKS[task] + '合并口径异常')
        currency = row.get('rCurrency') if task in SINA else row.get('CURRENCY', 'CNY' if task == 'quarter' else None)
        if currency != 'CNY' or row.get('unit', row.get('UNIT')) not in (None, '', '元', 'CNY'):
            errors.append(TASKS[task] + '币种或单位异常')
        if task != 'quarter' or 'NOTICE_DATE' in row:
            notice = day(row.get('publish_date' if task in SINA else 'NOTICE_DATE'))
            audit['notices'][task] = notice
            if not notice or not date <= notice <= today:
                errors.append(TASKS[task] + '公告日缺失或异常')
    if len(set(audit['notices'].values())) > 1:
        audit['warnings'].append('各表公告日不同，按最晚日期展示')
    audit['notice'] = max(filter(None, audit['notices'].values()), default=None)
    tables = {t: clean_statement(t, rows[t], audit) for t in SINA}
    balance, income, cash = (tables[t] for t in SINA)
    for t in ('period', 'quarter'):
        tables[t] = {}
        for key, value in rows[t].items():
            try:
                tables[t][key] = value if key in EM_METADATA else numeric(value)
            except QualityError:
                tables[t][key] = None
                audit['warnings'].append(f'{TASKS[t]} · {key} 数值或单位异常，已隔离')
    period, quarter = tables['period'], tables['quarter']

    def metric(row, key, required=True):
        try:
            return numeric(row.get(key))
        except QualityError:
            audit['errors' if required else 'warnings'].append(key + ' 数值或单位异常')
            return None

    assets = balance.get('资产总计')
    debt = balance.get('负债合计')
    equity = first(balance, '所有者权益(或股东权益)合计', '所有者权益合计', '股东权益')
    total = first(balance, '负债及股东权益总计', '负债和所有者权益(或股东权益)总计')
    flow = cash.get('经营活动产生的现金流量净额')
    compare(audit, '资产总计', assets, total, '资产 / 负债权益总计')
    compare(audit, '资产平衡', assets, None if None in (debt, equity) else debt + equity, '资产 / 负债加权益')
    if assets is not None and assets <= 0:
        errors.append('资产总计非正')
    if flow is None:
        errors.append('经营现金流净额缺值')
    summary = {'资产总计': assets, '负债合计': debt, '股东权益': equity, '经营现金流净额': flow}
    suffix = date[5:]
    if suffix not in QUARTERS:
        errors.append('非标准季度末')
    previous = series.get('period', {}).get(date[:5] + QUARTERS[QUARTERS.index(suffix)-1], {}) if suffix in QUARTERS[1:] else {}
    if previous and previous.get('CURRENCY') != 'CNY':
        errors.append('前期币种异常')
    for label, key, val in [('营收', 'TOTALOPERATEREVE', first(income, '营业总收入', '营业收入')),
                            ('归母净利润', 'PARENTNETPROFIT', first(income, '归属于母公司所有者的净利润', '归属于母公司的净利润'))]:
        cumulative = metric(period, key)
        single = metric(quarter, key)
        prior = Decimal(0) if suffix == '03-31' else metric(previous, key)
        expected = None if None in (cumulative, prior) else cumulative - prior
        compare(audit, '累计'+label, val, cumulative, '新浪 / 东财')
        compare(audit, '单季'+label, expected, single, '累计推算 / 东财单季')
        summary['累计'+label] = val
        summary['单季'+label] = single
    eps = metric(period, 'EPSJB', False)
    if not compare(audit, '基本每股收益', income.get('基本每股收益'), eps, '新浪 / 东财', False):
        eps = None
        income['基本每股收益'] = period['EPSJB'] = None
        if audit['checks'][-1]['delta'] is not None:
            quarter['EPSJB'] = None
            audit['warnings'].append('每股收益口径不一致，单季基本每股收益同步隔离')
    summary['基本每股收益'] = eps
    for row, key, name in [(period, 'ROEJQ', '加权净资产收益率'), (quarter, 'ROE_DILUTED', '单季摊薄净资产收益率')]:
        summary[name] = row[key] = metric(row, key, False)
    for t, fields in tables.items():
        audit['missing'][t] = [k for k, v in fields.items() if v is None]
    if any(d['action'] == '隔离' for d in audit['duplicates']):
        audit['warnings'].append('同名字段存在不同值，已隔离，详见同名字段')
    audit['ok'] = not errors
    return audit, dict(date=date, notice=audit['notice'], notices=audit['notices'], warnings=audit['warnings'], metrics=summary, tables=tables)


def write_json(path, obj):
    raw = json.dumps(obj, ensure_ascii=False, default=lambda n: format(n, 'f'), allow_nan=False).encode()
    path.write_bytes(raw)
    return hashlib.sha256(raw).hexdigest()


def fetch(code, task):
    import akshare as ak
    from akshare.utils import http
    if task in SINA:
        fn = ak.stock_financial_report_sina
        args = dict(stock=symbol(code)[-2:].lower()+code, symbol=TASKS[task])
    else:
        fn = ak.stock_financial_analysis_indicator_em
        args = dict(symbol=symbol(code), indicator=TASKS[task])
    original = http.get
    responses = []

    def capture(*a, **kw):
        kw['timeout'] = 15
        response = original(*a, **kw)
        response.raise_for_status()
        responses.append(response.content)
        return response

    http.get = capture
    try:
        frame = fn(**args)
        if len(responses) != 1 or frame.empty:
            raise QualityError('原文缺失、分页或空表')
        return responses[0], dict(function=fn.__name__, request=args, akshare=ak.__version__)
    finally:
        http.get = original


def collect(code, folder, getter=fetch):
    series, sources = {}, {}
    for task, label in TASKS.items():
        if getter is fetch and series:
            time.sleep(0.6)
        try:
            try:
                raw, meta = getter(code, task)
            except (ConnectionError, TimeoutError, OSError):
                time.sleep(1)
                raw, meta = getter(code, task)
            (folder / (task+'.json')).write_bytes(raw)
            series[task] = index_response(code, task, loads(raw))
            sources[task] = dict(**meta, time=stamp(), count=len(series[task]), sha256=hashlib.sha256(raw).hexdigest())
        except Exception as exc:
            reason = str(exc) if isinstance(exc, QualityError) else type(exc).__name__
            raise QualityError(f'{label}采集失败 · {reason}') from exc
    dates = sorted(set().union(*series.values()), reverse=True)
    today = stamp()[:10]
    audits, records = [], []
    for date in dates:
        audit, record = verify(date, series, today)
        audits.append(audit)
        if audit['ok']:
            records.append(record)
    info = dict(code=code, version=folder.name, collectedAt=stamp(), latest=dates[0],
                total=len(dates), passed=len(records), dates=[r['date'] for r in records])
    audit_hash = write_json(folder / 'audit.json', dict(**info, sources=sources, audits=audits))
    data_hash = write_json(folder / 'verified.json', dict(**info, sources=sources, units=UNITS, records=records))
    return dict(**info, auditHash=audit_hash, dataHash=data_hash)


if __name__ == '__main__':
    code, location = sys.argv[1:]
    if not re.fullmatch(r'[036]\d{5}', code):
        sys.exit(1)
    try:
        result = collect(code, Path(location))
    except QualityError as exc:
        result = {'error': str(exc)}
    print(json.dumps(result))
