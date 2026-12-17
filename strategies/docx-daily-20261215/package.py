"""在项目根目录运行，按白名单创建独立服务器增量包。"""
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

source=Path(__file__).resolve().parent
dest=source.parents[1]/'outputs'/source.name
dest.mkdir(parents=True,exist_ok=True)
prefix='M-quant-daily2-20261215'
items={name:(source/name).read_bytes().replace(b'\r\n',b'\n')
       for name in ['macd_daily.py','daban_daily.py','publish.mjs','install.py','README.md']}
items['python-engine.mjs']=(source.parents[1]/'platform/quant-factor-platform/backtest/python-engine.mjs').read_bytes().replace(b'\r\n',b'\n')
items['SHA256SUMS']=''.join(sha256(content).hexdigest()+'  '+name+'\n' for name,content in items.items()).encode('ascii')
out=dest/(prefix+'.zip')
with ZipFile(out,'w',compression=ZIP_DEFLATED,compresslevel=9) as z:
    for name,content in items.items():
        z.writestr(prefix+'/'+name,content)
with ZipFile(out) as z:
    assert z.testzip() is None
    assert len(z.namelist())==len(items)
    for name,content in items.items():
        assert z.read(prefix+'/'+name)==content
(out.parent/(out.name+'.sha256')).write_bytes((sha256(out.read_bytes()).hexdigest()+'  '+out.name+'\n').encode('ascii'))
(dest/'服务器导入说明.md').write_bytes(items['README.md'])
print(out, out.stat().st_size,'bytes')
