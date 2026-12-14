"""同日多份文件按封面核实正文、摘要和交易所版本，不能判定的保留逐值核对。"""
from __future__ import annotations

import gzip
import json
import re
from pathlib import Path

from cache_cninfo_statement_pages import DOWNLOAD, INDEX, STORE, atomic, page_path, read, sha256


def classify(pair):
    for i in range(2):
        item, other = pair[i], pair[1-i]
        if re.search(r'(?:年度|季度)报告(?:正文|摘要)', item['cover'][:130]):
            if (not re.search('正文|摘要', other['cover'][:130])
                    and other['pageCount'] > item['pageCount'] and '报告' in other['cover']):
                return other, item, 'explicit_summary_or_body'
        if '香港交易及結算' in item['cover'] and '报告（A股）' in other['cover']:
            return other, item, 'explicit_hk_vs_a_share'
    return None


def inspect(row):
    with gzip.open(page_path(row), 'rt', encoding='utf-8') as stream:
        doc = json.load(stream)
    if row['sha256'] != doc['pdfSha256']:
        raise ValueError('同日版本页缓存指纹不符')
    cover = re.sub(r'\s+', '', doc['pages'].get('1', ''))[:200]
    return dict(announcementId=row['announcementId'], sha256=row['sha256'],
                cover=cover, pageCount=doc['pageCount'])


def main():
    manifest = read(DOWNLOAD)
    expected = {(s['code'], r['period']) for s in read(INDEX)['sources'] for r in s['reports']
                if r['requiresOriginalComparison']}
    seen, decisions, unresolved, identical = set(), [], [], []
    for source in manifest['sources']:
        for row in source['reports']:
            if not row['requiresOriginalComparison']:
                continue
            versions = [row] + row['alternateOriginals']
            if not all(v.get('sha256') and page_path(v).exists() for v in versions):
                continue
            candidates = [inspect(v) for v in versions]
            seen.add((source['code'], row['period']))
            evidence = dict(code=source['code'], period=row['period'], publishedDate=row['publishedDate'],
                            versions=candidates)
            if len({v['sha256'] for v in candidates}) == 1:
                identical.append(evidence)
                continue
            choice = classify(candidates) if len(candidates) == 2 else None
            if not choice:
                unresolved.append(evidence)
                continue
            keep, reject, reason = choice
            decisions.append(dict(**evidence, reason=reason, keepId=keep['announcementId'], rejectId=reject['announcementId'],
                                  keepSha256=keep['sha256'], rejectSha256=reject['sha256']))
    counts = dict(expected=len(expected), inspected=len(seen), resolvedByCover=len(decisions),
                  identical=len(identical), compareFields=len(unresolved), pending=len(expected-seen))
    atomic(STORE / 'supplements/versions.json', dict(schema='mquant-cninfo-cover-resolution.v1',
           sourceIndexSha256=sha256(INDEX), toolSha256=sha256(Path(__file__)),
           counts=counts, decisions=decisions, identical=identical, unresolved=unresolved,
           pending=sorted(expected-seen)))
    print(json.dumps(counts))


if __name__ == '__main__':
    main()
