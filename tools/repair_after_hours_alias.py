"""Fill verified pre-rename after-hours pairs without creating or changing bars."""
from __future__ import annotations

import argparse
import copy
import gzip
import hashlib
import json
from collections import Counter
from pathlib import Path

from build_unified_paper_history import atomic, encode, same_prices, same_volume, validate
from complete_unified_history_fields import numeric, verify_unchanged

OLD_CODE, NEW_CODE, EFFECTIVE = '300114', '302132', '2025-02-17'
SOURCE = 'sina.KC_MarketDataService.getKLineData:sz300114'
PROOF_URL = 'https://disc.static.szse.cn/disc/disk03/finalpage/2025-02-15/cedb693a-f5ee-4463-9682-ea33d406b569.PDF'
FIELDS = ('after_hours_volume_shares', 'afterHoursAmount')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def verified_pairs(raw, code=NEW_CODE, source_code=OLD_CODE):
    if code != NEW_CODE or source_code != OLD_CODE:
        raise ValueError('Unverified security identity')
    text = raw.decode('utf-8')
    # The original JSONP callback identifies the requested old security.
    if '_sz300114' not in text[:text.index('[')]:
        raise ValueError('Response does not identify the old security')
    rows = json.loads(text[text.index('['):text.rindex(']') + 1])
    result = {}
    seen = set()
    for row in rows:
        d = row['d']
        if d in seen:
            raise ValueError('Duplicate raw date')
        seen.add(d)
        if d >= EFFECTIVE or row.get('pv') is None or row.get('pa') is None:
            continue
        pv, pa = numeric(row['pv']), numeric(row['pa'])
        incoming = {k: numeric(row[k], True) for k in ('o', 'h', 'l', 'c')}
        shares = numeric(row['v'])
        if not pv.is_integer() or not shares.is_integer() or (pv == 0) != (pa == 0) or abs(pv * incoming['c'] - pa) > 1.01:
            raise ValueError('Invalid source units or price relation')
        result[d] = {**incoming, 'volume_shares': int(shares), FIELDS[0]: int(pv), FIELDS[1]: pa}
    return result


def repair(saved, pairs):
    if saved['code'] != NEW_CODE or saved['adjust'] != 'none':
        raise ValueError('Wrong target identity or price basis')
    result = copy.deepcopy(saved)
    counts = Counter()
    for row in result['rows']:
        extra = pairs.get(row['d'])
        if extra is None or row['d'] >= EFFECTIVE or all(row.get(k) is not None for k in FIELDS):
            continue
        if not same_prices(row, extra) or not same_volume(row, extra) or abs(extra[FIELDS[0]] * row['c'] - extra[FIELDS[1]]) > 1.01:
            raise ValueError('Same-date OHLCV mismatch: ' + row['d'])
        if any(row.get(k) is not None and row[k] != extra[k] for k in FIELDS):
            raise ValueError('Existing pair conflicts: ' + row['d'])
        for key in FIELDS:
            if row.get(key) is None:
                row[key] = extra[key]
                row.setdefault('fieldSources', {})[key] = SOURCE
        counts[row['d'][:4]] += 1
        validate(row)
    verify_unchanged(saved['rows'], result['rows'])
    return result, dict(counts)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    root = args.root.resolve(); runtime = root / 'outputs/live-market-data'
    out = runtime / 'after-hours-gap-repair'
    evidence = out / '300114-original.json.gz'
    raw = gzip.decompress(evidence.read_bytes())
    pairs = verified_pairs(raw)
    path = runtime / 'unified-history/302132.json'
    saved = json.loads(path.read_bytes()); result, counts = repair(saved, pairs)
    supplement_path = runtime / 'history-field-completion/normalized/302132.json'
    supplement = json.loads(supplement_path.read_bytes())
    by_date = {r['d']: r for r in supplement['rows']}
    for before, row in zip(saved['rows'], result['rows']):
        if any(before.get(k) is None and row.get(k) is not None for k in FIELDS):
            extra = by_date[row['d']]
            for k in FIELDS:
                if extra.get(k) is not None and extra[k] != row[k]:
                    raise ValueError('Supplement conflict')
                extra[k] = row[k]
                extra.setdefault('fieldSources', {})[k] = SOURCE
    proof = {'old_code': OLD_CODE, 'new_code': NEW_CODE, 'effective_date': EFFECTIVE,
             'announcement': PROOF_URL, 'raw_file': str(evidence.relative_to(root)),
             'raw_sha256': sha(raw), 'compressed_sha256': sha(evidence.read_bytes()),
             'source': SOURCE, 'filled_pairs_by_year': counts}
    supplement.setdefault('completion', {})['after_hours_alias'] = proof
    supplement.setdefault('input_sha256', {})[str(evidence.relative_to(root))] = proof['compressed_sha256']
    report = {'schema': 'mquant.after-hours-alias-repair.v1', 'pass': True, 'applied': args.apply,
              'before_bars': len(saved['rows']), 'after_bars': len(result['rows']),
              'filled_pairs': sum(counts.values()), 'by_year': counts, 'identity': proof}
    if args.apply and counts:
        for p in (path, supplement_path):
            backup = out / ('before-' + p.parent.name + '-302132.json.gz')
            if not backup.exists():
                atomic(backup, gzip.compress(p.read_bytes(), mtime=0))
        atomic(supplement_path, encode(supplement))
        # Rebuild uses the permanent supplement; the builder refreshes unified hashes.
    atomic(out / 'repair-report.json', encode(report))
    print(json.dumps(report))


if __name__ == '__main__':
    main()
