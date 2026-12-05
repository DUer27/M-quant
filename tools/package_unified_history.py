"""Package verified historical candles as bounded ordinary-Git ZIP files."""
from __future__ import annotations

import argparse
import hashlib
import json
import zipfile
from pathlib import Path

from build_unified_paper_history import atomic, encode, validate


def sha(data):
    return hashlib.sha256(data).hexdigest()


def package(root, destination, max_inflated=128 * 1024 * 1024):
    root, destination = Path(root).resolve(), Path(destination).resolve()
    runtime = root / 'outputs/live-market-data'
    manifest_bytes = (runtime / 'unified-history/manifest.json').read_bytes()
    manifest = json.loads(manifest_bytes)
    library = json.loads((root / 'platform/quant-factor-platform/config/stock-library.json').read_text('utf-8-sig'))
    names = {r['code']: r['name'] for r in library['stocks']}
    assert manifest['pass'] and manifest['stocks'] == manifest['requested'] == len(names)
    destination.mkdir(parents=True, exist_ok=True)
    groups, group, group_bytes, stocks = [], [], 0, []
    total_bars = total_months = after_hours = 0
    for record in manifest['records']:
        code = record['code']
        data = (runtime / 'unified-history' / (code + '.json')).read_bytes()
        assert sha(data) == record['sha256'], 'Unified file hash changed: ' + code
        saved = json.loads(data)
        assert saved['name'] == names[code] and saved['code'] == code
        assert saved['adjust'] == 'none' and saved['volume_unit'] == 'shares' and saved['amount_unit'] == 'yuan'
        assert saved['count'] == len(saved['rows']) == record['bars']
        previous = ''
        for row in saved['rows']:
            validate(row)
            assert previous < row['d'] <= saved['as_of'] and row['d'] >= saved['target_start']
            previous = row['d']
        months = len({r['d'][:7] for r in saved['rows']})
        total_bars += saved['count']; total_months += months
        known = sum(r.get('afterHoursAmount') is not None for r in saved['rows'])
        after_hours += known
        stock = {'code': code, 'name': saved['name'], 'bars': saved['count'], 'months': months,
                 'first': saved['first_date'], 'last': saved['last_date'], 'after_hours_known': known}
        stocks.append(stock)
        members = [('unified/' + code + '.json', runtime / 'unified-history' / (code + '.json'))]
        sidecar = runtime / 'after-hours/2026' / (code + '.json')
        if sidecar.exists():
            members.append(('after-hours/' + code + '.json', sidecar))
        size = sum(path.stat().st_size for _, path in members)
        assert size < max_inflated
        if group and group_bytes + size > max_inflated:
            groups.append(group); group = []; group_bytes = 0
        group.extend(members); group_bytes += size
    if group_bytes + len(manifest_bytes) > max_inflated:
        groups.append(group); group = []
    group.append(('unified/manifest.json', runtime / 'unified-history/manifest.json')); groups.append(group)
    assert total_bars == manifest['totals']['bars']
    parts = []
    # Each part is a complete, independently readable ZIP, never a split ZIP stream.
    for i, paths in enumerate(groups, 1):
        members = [(name, path.read_bytes()) for name, path in paths]
        filename = f'history-{i:03d}.zip'
        target = destination / filename
        temporary = target.with_suffix('.zip.tmp')
        with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            for name, payload in members:
                info = zipfile.ZipInfo(name, date_time=(2026, 12, 4, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o100644 << 16
                archive.writestr(info, payload, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
        data = temporary.read_bytes()
        assert len(data) < 48 * 1024 * 1024, 'Part exceeds bounded Git size'
        temporary.replace(target)
        files = [{'path': name, 'bytes': len(payload), 'sha256': sha(payload)} for name, payload in members]
        parts.append({'archive': filename, 'bytes': len(data), 'sha256': sha(data),
                      'uncompressed_bytes': sum(f['bytes'] for f in files), 'files': files})
        print(json.dumps({'part': i, 'files': len(files), 'compressed_bytes': len(data)}), flush=True)
    identity = sha('\n'.join(f['path'] + ':' + f['sha256'] for p in parts for f in p['files']).encode())
    descriptor = {'schema': 'mquant.paper-unified-history-bundle.v1', 'id': 'unified-history-' + manifest['as_of'].replace('-', '') + '-' + identity[:16],
                  'adjust': 'none', 'volume_unit': 'shares', 'amount_unit': 'yuan', 'start': manifest['target_start'], 'end': manifest['as_of'],
                  'stock_count': len(stocks), 'daily_bars': total_bars, 'monthly_bars': total_months, 'after_hours_known': after_hours,
                  'archive_bytes': sum(p['bytes'] for p in parts), 'uncompressed_bytes': sum(p['uncompressed_bytes'] for p in parts),
                  'contains_accounts': False, 'contains_credentials': False, 'stocks': stocks, 'parts': parts}
    atomic(destination / 'bundle.json', encode(descriptor))
    print(json.dumps({k: v for k, v in descriptor.items() if k not in ('stocks', 'parts')}), flush=True)
    return descriptor


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--destination', type=Path)
    args = parser.parse_args()
    package(args.root, args.destination or args.root / 'data-bundles/paper-unified-history')
