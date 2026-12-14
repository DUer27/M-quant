"""下载并解析通达信免费历史财务档案，保存原字段及公告日期，不冒充历史版本库。"""
from __future__ import annotations

import ast
import gzip
import hashlib
import io
import json
import struct
import time
import zipfile
from datetime import datetime, timezone

import requests

from strategy_pool_history import ROOT, DATA, sha256
from prepare_ohlcv_pool_backtests import atomic

BASE = 'http://down.tdx.com.cn:8001/tdxfin/'


def decode_archive(payload, names):
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        paths = [name for name in archive.namelist() if name.lower().endswith('.dat')]
        if len(paths) != 1 or archive.testzip() is not None:
            raise ValueError('财务压缩包结构或CRC不符')
        data = archive.read(paths[0])
    header = struct.unpack_from('<hIHIII', data)
    report_date, count, size = header[1], header[2], header[4]
    if size % 4 or not 200 <= size // 4 <= 2000 or not 0 < count < 20000:
        raise ValueError('财务档案头部无效')
    rows = []
    for index in range(count):
        code, marker, offset = struct.unpack_from('<6scI', data, 20 + index * 11)
        code = code.decode('ascii')
        values = struct.unpack_from('<' + str(size // 4) + 'f', data, offset)
        if not code.isdigit() or len(code) != 6:
            raise ValueError('财务证券代码无效')
        rows.append({'code': code, 'reportDate': str(report_date), 'values': list(values)})
    return {'reportDate': str(report_date), 'fieldCount': size // 4, 'fields': names[1:1 + size // 4], 'rows': rows}


def main():
    directory = DATA / 'raw/financials/tdx-archives'
    directory.mkdir(parents=True, exist_ok=True)
    session = requests.Session()
    listing = directory / 'gpcw.txt'
    if not listing.exists():
        response = session.get(BASE + 'gpcw.txt', timeout=(5, 25))
        response.raise_for_status()
        listing.write_bytes(response.content)
        time.sleep(1)
    column_source = ROOT / 'outputs/audits/three-year-data-fill-20261213/free-source-round2-tdx-fin-cols.response'
    expression = ast.parse(column_source.read_text(encoding='utf-8')).body[0].value
    names = ast.literal_eval(expression)
    files = []
    for line in listing.read_text().splitlines():
        name, md5, length = line.strip().split(',')
        if not 'gpcw20210331.zip' <= name <= 'gpcw20250930.zip':
            continue
        target = directory / name
        if not target.exists():
            response = session.get(BASE + name, timeout=(5, 45))
            response.raise_for_status()
            temporary = target.with_suffix('.tmp')
            temporary.write_bytes(response.content)
            temporary.replace(target)
            time.sleep(1)
        payload = target.read_bytes()
        actual_md5 = hashlib.md5(payload).hexdigest()
        # 来源MD5个别前导0省略，比较数值而非直接补造摘要。
        if len(payload) != int(length) or int(actual_md5, 16) != int(md5, 16):
            raise ValueError(name + '来源长度或MD5不匹配')
        decoded = decode_archive(payload, names)
        output = directory / (name[:-4] + '.json.gz')
        if not output.exists():
            with gzip.open(output.with_suffix('.tmp'), 'wt', encoding='utf-8', compresslevel=5) as stream:
                json.dump(decoded, stream, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
            output.with_suffix('.tmp').replace(output)
        files.append({'file': target.relative_to(ROOT).as_posix(), 'sha256': sha256(target), 'md5': actual_md5,
                      'reportDate': decoded['reportDate'], 'securities': len(decoded['rows']), 'fieldCount': decoded['fieldCount'],
                      'decodedFile': output.relative_to(ROOT).as_posix(), 'decodedSha256': sha256(output)})
        print(json.dumps({'phase': 'tdx_archive', **{key: files[-1][key] for key in ['reportDate', 'securities', 'fieldCount']}}), flush=True)
        atomic(DATA / 'tdx-financial-manifest.json', {'schema': 'mquant-tdx-financial-archives.v1', 'status': 'collecting', 'files': files,
                'source': BASE, 'pointInTimeVersionsVerified': False, 'joinquantFieldEquivalenceVerified': False, 'backtestExecuted': False})
    atomic(DATA / 'tdx-financial-manifest.json', {'schema': 'mquant-tdx-financial-archives.v1', 'status': 'raw_archives_collected',
           'files': files, 'source': BASE, 'retrievedAt': datetime.now(timezone.utc).isoformat(),
           'pointInTimeVersionsVerified': False, 'joinquantFieldEquivalenceVerified': False, 'backtestExecuted': False,
           'note': '档案按报告期分组且可被供应商更新；财报公告日期不能独自证明每项数值是当年原版本。原始报告交叉核验后才能生成时点财务输入。'})


if __name__ == '__main__':
    main()
