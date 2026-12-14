"""只读已发布的巨潮清单。独立保存带页码的报表文本，可单独重跑解析和同日版本核验。"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

from strategy_pool_history import ROOT, DATA, read, sha256
from prepare_ohlcv_pool_backtests import atomic

STORE = DATA / 'derived/cninfo-pit'
PAGES = STORE / 'pages'
DOWNLOAD = DATA / 'cninfo-original-pdfs-manifest.json'
INDEX = DATA / 'cninfo-original-reports-manifest.json'
AUDIT = ROOT / 'outputs/audits/phase12-20261214'
sys.path.insert(0, str(DATA / 'dependencies'))
import pypdfium2 as pdf


def page_path(row):
    return PAGES / (row['sha256'] + '.json.gz')


def scan(row):
    f = ROOT / row['file']
    if sha256(f) != row['sha256']:
        raise ValueError('PDF 指纹错误')
    out = page_path(row)
    if out.exists():
        with gzip.open(out, 'rt', encoding='utf8') as stream:
            if json.load(stream)['pdfSha256'] == row['sha256']:
                return 'cached'
    pages = {}
    with pdf.PdfDocument(str(f)) as doc:
        n = len(doc)
        keep_to = 1
        for i in range(n):
            p = doc[i]
            t = p.get_textpage()
            try:
                text = t.get_text_range().replace('\r','').strip()
            finally:
                t.close()
                p.close()
            compact = re.sub(r'\s+', '', text)
            if re.search('资产负债表|利润表|现金流量表|财务状况表|综合收益表|损益表', compact):
                keep_to = i+3
            if i <= keep_to or re.search('资产总计|负债合计|营业总收入|每股收益|经营活动产生的现金流量净额|归属于母公司', compact):
                pages[i+1] = text
    payload = dict(pdfSha256=row['sha256'], pageCount=n, pages=pages)
    tmp = out.with_suffix('.tmp')
    tmp.write_bytes(gzip.compress(json.dumps(payload, ensure_ascii=False).encode(), compresslevel=2, mtime=0))
    tmp.replace(out)
    return 'scanned'


def rows(manifest):
    for company in manifest['sources']:
        for report in company['reports']:
            for version in [report, *report['alternateOriginals']]:
                yield version


def run(workers, follow):
    PAGES.mkdir(parents=True, exist_ok=True)
    done, errors = set(), {}
    last_change = time.monotonic()
    previous = None
    with ProcessPoolExecutor(max_workers=workers) as pool:
        while True:
            token = sha256(DOWNLOAD)
            m = read(DOWNLOAD)
            if token != previous:
                previous = token
                tasks = {r['sha256']: r for r in rows(m) if r.get('pdfCollected') and r['sha256'] not in done}
                pending = {pool.submit(scan,r): k for k,r in tasks.items()}
                for future in as_completed(pending):
                    key = pending[future]
                    try:
                        future.result()
                        done.add(key)
                        errors.pop(key, None)
                    except Exception as e:
                        errors[key] = str(e)
                    if len(done) % 100 == 0:
                        print(len(done), 'unique PDFs | errors', len(errors), flush=True)
                status = dict(manifestSha256=token, downloadStatus=m['status'], securities=len(m['sources']),
                              pdfRecords=sum(1 for _ in rows(m)), verifiedDistinctPDFs=len(done), errors=errors,
                              extractorSha256=sha256(Path(__file__)), backtestExecuted=False)
                atomic(AUDIT / 'page-cache.json', status)
                print(json.dumps(status)[:500],flush=True)
                last_change = time.monotonic()
            if not follow or m['status'] != 'collecting' or time.monotonic()-last_change > 1800:
                break
            if sha256(DOWNLOAD) == token:
                time.sleep(15)
    if errors:
        raise SystemExit('存在未通过文件检查或文本提取失败的 PDF')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workers',type=int,default=6)
    parser.add_argument('--follow',action='store_true')
    opts = parser.parse_args()
    run(opts.workers,opts.follow)

