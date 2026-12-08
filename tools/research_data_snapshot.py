"""Read the exact bytes of an immutable, single-provider research snapshot."""
from __future__ import annotations

import csv
from datetime import date, datetime
import hashlib
import io
import json
from pathlib import Path
import re

import numpy as np
import pandas as pd


# An explicitly supplied JSON null is an invalid reference, unlike an absent key.
NO_MARKET_DATA = object()
CALENDAR_SOURCE = 'akshare.tool_trade_date_hist_sina'
SNAPSHOT_ID = re.compile(r'md_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}')
COLUMNS = {'date', 'code', 'name', 'open', 'close', 'high', 'low', 'volume', 'amount',
           'source', 'adjust', 'volume_unit'}
PUBLISHED_SOURCES = {'sina.daily.qfq', 'eastmoney.daily.qfq', 'tencent.daily.qfq'}
ORIGIN_KEYS = {'schema', 'publicationPath', 'publicationHash', 'sourcePath', 'sourceHash',
               'calendarHash', 'sourceCounts'}


def canonical_json(value):
    """Cross-runtime evidence format: recursively sorted JSON, UTF-8, no whitespace."""
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')


def validate_published_origin(manifest, publication_raw):
    """Validate archived publication evidence without consulting mutable live files."""
    origin = manifest.get('origin')
    if (not isinstance(origin, dict) or set(origin) != ORIGIN_KEYS
            or origin.get('schema') != 'published-market-data-origin.v1'
            or origin.get('publicationPath') != 'source-publication.json'
            or any(not isinstance(origin.get(k), str) or not re.fullmatch(r'[a-f0-9]{64}', origin[k])
                   for k in ('publicationHash', 'sourceHash', 'calendarHash'))):
        raise ValueError('已发布日线缺少有效的原始输入证据。')
    if hashlib.sha256(publication_raw).hexdigest() != origin['publicationHash']:
        raise ValueError('原发布事实证据指纹不匹配。')
    publication = json.loads(publication_raw)
    if not isinstance(publication, dict) or publication_raw != canonical_json(publication):
        raise ValueError('原发布事实证据格式无效。')
    run = publication.get('run_id')
    path = origin.get('sourcePath')
    if (not isinstance(run, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', run)
            or path != f'outputs/live-market-data/snapshots/{run}/daily-qfq.csv'
            or not isinstance(publication.get('snapshot'), str)
            or not (publication['snapshot'].replace('\\', '/') == path
                    or publication['snapshot'].replace('\\', '/').endswith('/' + path))):
        raise ValueError('原发布快照路径或批次无效。')
    counts = publication.get('source_counts')
    if (not isinstance(counts, dict) or not counts or not set(counts).issubset(PUBLISHED_SOURCES)
            or any(type(n) is not int or n < 1 for n in counts.values())
            or not isinstance(origin.get('sourceCounts'), dict)
            or any(type(n) is not int or n < 1 for n in origin['sourceCounts'].values())
            or counts != origin.get('sourceCounts')
            or publication.get('adjust') != 'qfq' or publication.get('volume_unit') != 'hands'
            or type(publication.get('stocks')) is not int or publication['stocks'] != manifest['assets']
            or sum(counts.values()) != publication['stocks']
            or type(publication.get('rows')) is not int or publication['rows'] < manifest['rows']
            or publication.get('pool_hash') != manifest['poolHash']
            or type(publication.get('pool_version')) is not int or publication['pool_version'] < 1
            or not isinstance(publication.get('pool_id'), str) or not publication['pool_id']):
        raise ValueError('原发布股票池、来源数量、复权或成交量单位不匹配。')
    if _iso_date(publication.get('data_date')) < manifest['targetDate']:
        raise ValueError('研究日期超过原发布截止日。')
    return publication


def _iso_date(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
        raise ValueError('研究快照日期格式无效。')
    date.fromisoformat(value)
    return value


def _read_file(folder, filename):
    path = folder / filename
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'研究快照缺少普通文件 {filename}。')
    return path.read_bytes()


def _verified_file(folder, manifest, stem):
    name = {'data':'daily.csv', 'calendar':'calendar.json'}[stem]
    if manifest.get(stem + 'Path') != name:
        raise ValueError(f'研究快照路径须为 {name}。')
    raw = _read_file(folder, name)
    if hashlib.sha256(raw).hexdigest() != manifest.get(stem + 'Hash'):
        raise ValueError(f'研究快照 {name} 内容指纹不匹配。')
    return raw


def _check_manifest(m, scope):
    if (m.get('schemaVersion') != 'research-market-data.v1' or scope not in ('factor-activity','return-mapping')
            or m.get('scope') != scope or m.get('source') not in ('sina','eastmoney','tencent','published')):
        raise ValueError('研究快照版本、来源或研究范围不匹配。')
    if m.get('adjustment') != 'qfq' or m.get('volumeUnit') != 'hands':
        raise ValueError('研究快照必须为前复权行情，成交量单位须为手。')
    if not isinstance(m.get('sourceLabel'), str) or not m['sourceLabel'].strip():
        raise ValueError('研究快照缺少来源名称。')
    if not isinstance(m.get('createdAt'), str) or datetime.fromisoformat(m['createdAt']).tzinfo is None:
        raise ValueError('研究快照创建时间无效。')
    first, last, target = (_iso_date(m.get(key)) for key in ('firstDate','lastDate','targetDate'))
    if first > last or last != target or 'requestedAsOf' not in m:
        raise ValueError('研究快照日期边界不一致。')
    if m['requestedAsOf'] is not None and target > _iso_date(m['requestedAsOf']):
        raise ValueError('研究快照末日超出请求日期。')
    request_hash = m.get('requestHash')
    if not isinstance(request_hash, str) or not re.fullmatch(r'[a-f0-9]{64}', request_hash):
        raise ValueError('研究快照缺少有效的请求指纹。')

    stocks = m.get('stocks')
    if not isinstance(stocks, list) or not stocks:
        raise ValueError('研究快照股票清单无效。')
    names = {}
    for stock in stocks:
        if not isinstance(stock, dict):
            raise ValueError('研究快照股票清单无效。')
        code, name = stock.get('code'), stock.get('name')
        if (not isinstance(code, str) or not re.fullmatch(r'[0-9]{6}', code) or code in names
                or not isinstance(name, str) or not name.strip()):
            raise ValueError('研究快照股票代码、名称无效或重复。')
        names[code] = name
    pool_hash = hashlib.sha256('\n'.join(sorted(names)).encode()).hexdigest()
    if m.get('poolHash') != pool_hash or type(m.get('assets')) is not int or m['assets'] != len(names):
        raise ValueError('研究快照股票池指纹或数量不匹配。')
    coverage = m.get('coverage')
    expected = {'requested':len(names), 'completed':len(names), 'failed':0}
    if (not isinstance(coverage, dict) or coverage.get('failures') != [] or
            any(type(coverage.get(key)) is not int or coverage[key] != val for key,val in expected.items())):
        raise ValueError('研究快照股票覆盖不完整。')
    if type(m.get('rows')) is not int or m['rows'] < len(names):
        raise ValueError('研究快照行数无效。')
    return names


def _calendar(raw, target):
    document = json.loads(raw)
    if not isinstance(document, dict) or document.get('source') != CALENDAR_SOURCE:
        raise ValueError('研究快照缺少真实交易日历来源。')
    dates = document.get('dates')
    if not isinstance(dates, list) or not dates:
        raise ValueError('研究快照交易日历为空。')
    for day in dates:
        _iso_date(day)
    if dates != sorted(set(dates)) or dates[-1] != target:
        raise ValueError('研究快照交易日历须唯一递增并覆盖目标日。')
    return dates


def _read_bars(raw, m, dates, names, require_amount):
    with io.TextIOWrapper(io.BytesIO(raw), encoding='utf-8-sig', newline='') as csv_file:
        header = next(csv.reader(csv_file), [])
    if len(header) != len(set(header)) or not COLUMNS.issubset(header):
        raise ValueError('研究快照 CSV 有重复列或缺少必要字段。')
    frame = pd.read_csv(io.BytesIO(raw), encoding='utf-8-sig', dtype=str, keep_default_na=False)
    if len(frame) != m['rows'] or not isinstance(frame.index, pd.RangeIndex):
        raise ValueError('研究快照字段或行情行数不符。')
    published = m['source'] == 'published'
    sources_valid = (frame['source'].isin(PUBLISHED_SOURCES).all() if published
                     else frame['source'].eq(m['source'] + '.daily.qfq').all())
    if (not sources_valid or not frame['adjust'].eq('qfq').all()
            or not frame['volume_unit'].eq('hands').all()):
        raise ValueError('研究快照行情来源、前复权或成交量单位不匹配。')
    if published:
        per_stock = frame.groupby('code')['source']
        if (per_stock.nunique().gt(1).any()
                or per_stock.first().value_counts().to_dict() != m['origin']['sourceCounts']):
            raise ValueError('已发布日线同一证券混接来源，或来源数量不符。')
    if not frame['code'].map(names).eq(frame['name']).all():
        raise ValueError('研究快照股票代码或名称不匹配。')
    if frame.duplicated(['date','code']).any() or not frame['date'].isin(dates).all():
        raise ValueError('研究快照包含重复股票日或交易日历外行情。')
    last_codes = set(frame.loc[frame['date'] == m['targetDate'], 'code'])
    if (last_codes != set(names) or frame['date'].min() != m['firstDate']
            or frame['date'].max() != m['targetDate']):
        raise ValueError('研究快照首日或目标交易日个股覆盖不匹配。')
    for field in ('open','high','low','close','volume','amount'):
        values = frame[field]
        if field == 'amount':
            values = values.replace('', np.nan)
        try:
            frame[field] = pd.to_numeric(values, errors='raise')
        except (ValueError, TypeError) as exc:
            raise ValueError(f'研究快照 {field} 必须为有效数字。') from exc
        numeric = frame[field].dropna().to_numpy()
        if not np.isfinite(numeric).all() or (numeric < 0).any():
            raise ValueError(f'研究快照 {field} 非有限或小于零。')
    prices = frame[['open','high','low','close']]
    if (prices.isna().any().any() or (prices <= 0).any().any() or frame['volume'].isna().any()
            or (frame['high'] + 1e-8 < prices.max(axis=1)).any()
            or (frame['low'] - 1e-8 > prices.min(axis=1)).any()):
        raise ValueError('研究快照价格或成交量无效。')
    if frame.loc[frame.source.eq('tencent.daily.qfq'), 'amount'].notna().any():
        raise ValueError('腾讯前复权日线没有真实成交额，快照字段不符。')
    if require_amount and frame['amount'].isna().any():
        raise ValueError('启用流动性因子需要真实成交额，所选行情存在缺失。')
    frame['date'] = pd.to_datetime(frame['date'])
    return frame.sort_values(['date','code']).reset_index(drop=True)


def load_research_snapshot(project_root, market_data, scope, require_amount=False):
    """Recheck the resolved manifest on disk, then parse only the verified bytes."""
    if not isinstance(market_data, dict):
        raise ValueError('研究快照引用须为完整清单。')
    identity = market_data.get('snapshotId')
    if not isinstance(identity, str) or not SNAPSHOT_ID.fullmatch(identity):
        raise ValueError('研究快照标识无效。')
    folder = Path(project_root).resolve()
    for component in ('outputs','research-market-data','snapshots',identity):
        folder = folder / component
        if folder.is_symlink() or not folder.is_dir():
            raise ValueError('研究快照目录无效或包含符号链接。')
    try:
        manifest = json.loads(_read_file(folder, 'manifest.json'))
        # Canonical serialization also distinguishes JSON booleans from integers.
        if json.dumps(manifest, sort_keys=True) != json.dumps(market_data, sort_keys=True):
            raise ValueError('研究快照清单与已解析输入不匹配。')
        names = _check_manifest(manifest, scope)
        if manifest['source'] == 'published':
            validate_published_origin(manifest, _read_file(folder, 'source-publication.json'))
        dates = _calendar(_verified_file(folder, manifest, 'calendar'), manifest['targetDate'])
        frame = _read_bars(_verified_file(folder, manifest, 'data'), manifest, dates, names, require_amount)
        return frame, pd.DatetimeIndex(dates), manifest
    except OSError as exc:
        raise ValueError('研究快照文件读取失败。') from exc
