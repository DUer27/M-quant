"""补查聚宽财务重建所需的首次披露。原清单及原件只读，新增文件和覆盖关系单独保存。"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import sqlite3
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests
from strategy_pool_history import ROOT, DATA, read, sha256
from prepare_ohlcv_pool_backtests import atomic
from cache_cninfo_statement_pages import INDEX, PAGES, STORE, scan, page_path


DEST = STORE / 'supplements'
BASE = DATA / 'raw/financials/cninfo-originals'
PERIODS = [f'{i // 4}Q{i % 4 + 1}' for i in range(2020 * 4 + 3, 2025 * 4 + 3)]
CN = timezone(timedelta(hours=8))
HOST = 'https://static.cninfo.com.cn/'
SEARCH = 'https://www.cninfo.com.cn/new/hisAnnouncement/query'
TARGETS = ['600066-2024Q1', '600426-2021Q1', '601006-2021Q2', '601006-2024Q4',
           '601689-2023Q1', '601857-2022Q4', '601877-2021Q2', '603993-2022Q4']


def relative(path):
    return path.relative_to(ROOT).as_posix()


def publication(r):
    return datetime.fromtimestamp(r['announcementTime'] / 1000, CN).date().isoformat()


def period_hint(title, published):
    """标题仅作候选，年度或公司简称缺失时须另验封面。"""
    text = re.sub(r'[\s_]|<[^>]+>', '', title)
    if re.search('更新后|修正|修订|摘要|正文|更正|英文|H股|港股|关于|社会责任|内部控制|董事|说明会|审计|专项|补充', text):
        return None
    if re.search('一季(?:度)?报', text):
        q = 1
    elif re.search('半年(?:度)?(?:A股)?报|中期报告', text):
        q = 2
    elif re.search('三季(?:度)?报', text):
        q = 3
    elif re.search('年度报|年报', text):
        q = 4
    else:
        return None
    return str(int(published[:4]) - (q == 4)) + 'Q' + str(q)


def query_extra(session, fetch):
    orgs = {r['code']: r['orgId'] for r in read(BASE / 'stock-list.json')['stockList']}
    extra = defaultdict(list)
    for target in TARGETS:
        code, period = target.split('-')
        q = int(period[-1])
        year = int(period[:4]) + (q == 4)
        first, last, key = {1: ('04-01', '04-30', '季度'), 2: ('07-01', '08-31', '半年'),
                            4: ('02-01', '04-30', '年度')}[q]
        params = dict(pageNum=1, pageSize=30, column='sse', tabName='fulltext', stock=code + ',' + orgs[code],
                      seDate=f'{year}-{first}~{year}-{last}', isHLtitle='false', searchkey=key)
        cache = DEST / 'index' / (target + '.json')
        if not cache.exists() and fetch:
            response = session.post(SEARCH, data=params, timeout=(6, 25))
            response.raise_for_status()
            atomic(cache, dict(source=response.url, parameters=params, response=response.json()))
            time.sleep(0.8)
        if cache.exists():
            payload = read(cache)
            if payload['parameters'] != params or payload['source'] != SEARCH:
                raise ValueError('补查索引身份不一致 ' + target)
            extra[code].append({'file': relative(cache), 'sha256': sha256(cache)})
    return extra


def proposals(session, fetch):
    extra = query_extra(session, fetch)
    groups, gaps = defaultdict(dict), {}
    for src in read(INDEX)['sources']:
        code = src['code']
        current = {r['period']: r for r in src['reports']}
        taken = {r['announcementId'] for r in src['reports']}
        taken.update(v['announcementId'] for r in src['reports'] for v in r['alternateOriginals'])
        for period in set(PERIODS) - current.keys():
            gaps[code, period] = 'outside_index_history' if period < min(current) or period > max(current) else 'missing_within_index'
        for source in src['indexSources'] + extra[code]:
            index = ROOT / source['file']
            if sha256(index) != source['sha256']:
                raise ValueError('原索引指纹不符 ' + str(index))
            for r in read(index)['response']['announcements']:
                aid, name, day = r['announcementId'], r['announcementTitle'], publication(r)
                if aid in taken or r['secCode'] != code:
                    continue
                p = period_hint(name, day)
                if p not in PERIODS:
                    continue
                old = current.get(p)
                if old:
                    if '平安银行' in old['title'] and code == '601318':
                        reason = 'wrong_issuer'
                    elif '正文' in old['title'] and '全文' in name:
                        reason = 'full_text_instead_of_body'
                    elif day == old['publishedDate'] and ('全文' in name or (code == '600188' and p == '2021Q2')):
                        reason = 'additional_full_text'
                    else:
                        continue
                else:
                    reason = 'missing_period'
                if not re.fullmatch(r'finalpage/\d{4}-\d\d-\d\d/\d+\.[Pp][Dd][Ff]', r['adjunctUrl']):
                    continue
                groups[code, p].setdefault(aid, dict(period=p, announcementId=aid, title=name,
                    publishedDate=day, source=HOST+r['adjunctUrl'], indexSource=source, reason=reason,
                    supersedesAnnouncementId=old['announcementId'] if old else None))
    for code in ('601006', '601877'):
        external = mirror_report(session, code, fetch)
        if external:
            groups[code, '2021Q2'][external['announcementId']] = external
    return {k: list(v.values()) for k, v in groups.items()}, gaps


def mirror_report(session, code, fetch):
    """两份巨潮未列的半年报，以交易所索引核实披露时间、证券及标题，新浪仅提供原件。"""
    day = '2021-08-27'
    index = DEST / 'index'
    sse = index / (code + '-sse.json')
    sina = index / (code + '-sina.html')
    full = index / (code + '-sina-report.html')
    if not sse.exists() and fetch:
        params = dict(isPagination='true', productId=code, securityType='0101,120100,020100,020200,120200',
                      reportType='ALL', beginDate='2021-08-26', endDate='2021-08-28')
        params.update({'pageHelp.pageSize':'100', 'pageHelp.pageNo':'1', 'pageHelp.beginPage':'1',
                       'pageHelp.endPage':'1', 'pageHelp.cacheSize':'1'})
        resp = session.get('https://query.sse.com.cn/security/stock/queryCompanyBulletin.do',
                           params=params, headers={'Referer':'https://www.sse.com.cn/'}, timeout=(6,25))
        resp.raise_for_status()
        atomic(sse, dict(source=resp.url, parameters=params, response=resp.json()))
    url = f'https://money.finance.sina.com.cn/corp/go.php/vCB_AllBulletin/stockid/{code}/ftype/zqbg.phtml?year=2021'
    if not sina.exists() and fetch:
        res = session.get(url, timeout=(6,25))
        res.raise_for_status()
        sina.write_bytes(res.content)
    if not sse.exists() or not sina.exists():
        return None
    hits = [r for r in read(sse)['response']['result'] if r['SECURITY_CODE'] == code and r['SSEDATE'] == day
            and r['TITLE'].endswith('2021年半年度报告') and r['BULLETIN_TYPE'] == '半年报']
    if len(hits) != 1:
        raise ValueError('上交所披露期别或证券不明确 ' + code)
    row = hits[0]
    line = re.search(day + r"&nbsp;<a [^>]*href='(/corp/view/vCB_AllBulletinDetail.php\?stockid=" + code +
                     r"&id=(\d+))'>[^<]*" + re.escape(row['TITLE']) + '</a>', sina.read_bytes().decode('gb18030', 'ignore'))
    if not line:
        raise ValueError('新浪原件与交易所索引不符 ' + code)
    detail = 'https://money.finance.sina.com.cn' + line[1]
    if not full.exists() and fetch:
        res = session.get(detail, timeout=(6,25))
        res.raise_for_status()
        full.write_bytes(res.content)
    if not full.exists():
        return None
    match = re.search(r"href='(https?://file\.finance\.sina\.com\.cn/[^']+/" + day + '/' + line[2] +
                      r"\.PDF)'", full.read_bytes().decode('gb18030', 'ignore'))
    if not match:
        raise ValueError('镜像附件与公告身份不符 ' + code)
    return dict(period='2021Q2', announcementId='Sina' + line[2], title=row['TITLE'], publishedDate=day,
                source=match[1].replace('http://', 'https://'), reason='missing_period',
                indexSource=dict(file=relative(sse), sha256=sha256(sse), url=read(sse)['source'], exchangePath=row['URL']),
                mirrorIndex=[dict(file=relative(p), sha256=sha256(p), url=u) for p, u in [(sina,url),(full,detail)]],
                supersedesAnnouncementId=None)


def collect(session, code, row, fetch):
    aid = row['announcementId']
    path = DEST / code / (aid + '.pdf')
    cached = list((BASE / code).glob('*-' + aid + '.pdf'))
    if cached:
        path = cached[0]
    if not path.exists():
        if not fetch:
            return None
        path.parent.mkdir(parents=True, exist_ok=True)
        headers = {'Referer':'https://money.finance.sina.com.cn/'} if aid.startswith('Sina') else {}
        response = session.get(row['source'], headers=headers, timeout=(6, 45))
        response.raise_for_status()
        if not response.content.startswith(b'%PDF') or b'%%EOF' not in response.content[-4096:]:
            raise ValueError('PDF 格式或末尾标志不符')
        tmp = path.with_suffix('.part')
        tmp.write_bytes(response.content)
        tmp.replace(path)
        time.sleep(0.8)
    row.update(file=relative(path), sha256=sha256(path), pdfCollected=True)
    PAGES.mkdir(exist_ok=True, parents=True)
    scan(row)
    with gzip.open(page_path(row), 'rt', encoding='utf-8') as stream:
        pages = json.load(stream)
    cover = re.sub(r'\s+', '', pages['pages'].get('1', '') + pages['pages'].get('2', ''))
    row['cover'] = cover[:220]
    row['pageCount'] = pages['pageCount']
    return row


def reject(row):
    """返回未通过原因。取消件只保留证据，不能默认当时可用。"""
    if '取消' in row['title']:
        return 'cancelled_original_unverified_availability'
    if row['announcementId'] == '1210902291':
        return 'traditional_chinese_interim_already_have_domestic_full_text'
    if re.search(r'(?:年度|季度)报告摘要', row['cover'][:120]):
        return 'summary_with_ambiguous_title'
    p = row['period']
    cn_year = p[:4].translate(str.maketrans('0123456789', '零一二三四五六七八九'))
    q = {'1': '第?一季', '2': '半年|中期|中报', '3': '第?三季', '4': '年度|年报'}[p[-1]]
    if not re.search(f'(?:{p[:4]}|{cn_year})年?(?:{q})', row['cover']):
        # 人工核验过首页，中文内嵌字形缺少正确的 ToUnicode 映射，按此特定文件散列记录。
        if row['sha256'] == 'b708443f7a04ed58fc9dcc7642a09c471c40113e6be68d45594a626101efdbcb':
            row['coverCheck'] = 'visual_confirmed_2021_H1_text_encoding_issue'
        else:
            return 'period_not_confirmed_by_cover'
    if row['reason'] == 'wrong_issuer' and not (row['code'] in row['cover'] and '中国平安' in row['cover']):
        return 'wrong_issuer'
    if row['announcementId'] == '1216518952':
        row['coverCheck'] = 'visual_confirmed_601689_2023Q1_index_year_incorrect'
    return None


def publish(rows, failures, gaps):
    selected, excluded, sources = defaultdict(list), [], defaultdict(list)
    for row in rows:
        reason = reject(row)
        if reason:
            excluded.append(dict(row, excludedReason=reason))
            continue
        selected[row['code'], row['period']].append(row)
    replacements = 0
    for (code, period), options in sorted(selected.items()):
        earliest = min(r['publishedDate'] for r in options)
        first = sorted((r for r in options if r['publishedDate'] == earliest), key=lambda r: r['announcementId'])
        main = dict(first[0], alternateOriginals=first[1:], requiresOriginalComparison=len(first) > 1)
        sources[code].append(main)
        replacements += int(bool(main['supersedesAnnouncementId']))
    snapshot = read(ROOT / 'outputs/long-backtest/latest-snapshot.json')['snapshotId']
    db = ROOT / 'outputs/long-backtest/snapshots' / snapshot / 'data.sqlite'
    with sqlite3.connect(db.as_uri() + '?mode=ro', uri=True) as connection:
        dates = {c: (ipo, end) for c, ipo, end in connection.execute('SELECT code,ipo_date,out_date FROM securities')}
    unconfirmed, outside = [], []
    for code, period in sorted(gaps.keys() - selected.keys()):
        ipo, end = dates.get(code, (None,None))
        last = period[:4] + ('-03-31','-06-30','-09-30','-12-31')[int(period[-1]) - 1]
        entry = dict(code=code, period=period, ipoDate=ipo, outDate=end)
        if (ipo and last < ipo) or (end and last > end):
            outside.append(entry)
        else:
            reason = next((r['excludedReason'] for r in excluded if (r['code'],r['period']) == (code,period)), gaps[code,period])
            unconfirmed.append(dict(entry, reason=reason))
    result = dict(schema='mquant-cninfo-pit-supplements.v1', originalIndexSha256=sha256(INDEX),
                  toolSha256=sha256(Path(__file__)), securitySnapshot=snapshot,
                  candidatePdfs=len(rows), originalGridGaps=len(gaps), newlyCovered=len(selected)-replacements,
                  replacements=replacements, missingWithinListing=len(unconfirmed), outsideListing=len(outside),
                  excludedPdfs=len(excluded), failures=failures, strategyIndicatorsComplete=False, backtestExecuted=False)
    atomic(DEST / 'unresolved.json', dict(**result, unconfirmed=unconfirmed, outsideListingPeriods=outside, excluded=excluded))
    atomic(DEST / 'manifest.json',dict(**result, sources=[dict(code=c,reports=reports) for c,reports in sources.items()]))
    print(json.dumps(result, ensure_ascii=False),flush=True)


def main(fetch=False):
    session = requests.Session()
    session.headers.update({'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.cninfo.com.cn/'})
    DEST.mkdir(exist_ok=True, parents=True)
    groups, gaps = proposals(session, fetch)
    rows, failures = [], []
    print('groups', len(groups), 'pdfs', sum(len(v) for v in groups.values()), 'gaps', len(gaps), flush=True)
    for (code, period), items in sorted(groups.items()):
        for row in items:
            try:
                record = collect(session, code, row, fetch)
                if record:
                    rows.append(dict(code=code, **record))
                    print(code, period, row['title'], row['pageCount'], row['cover'][:60], flush=True)
            except Exception as e:
                failures.append(dict(code=code, period=period, announcementId=row['announcementId'], message=str(e)))
                print(failures[-1], flush=True)
    atomic(DEST / 'candidates.json', dict(records=rows, failures=failures))
    publish(rows, failures, gaps)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--download', action='store_true')
    main(parser.parse_args().download)
