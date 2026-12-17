"""用兼容包实际代码、模拟模型返回和合成行情验证工程师新策略链路。无外网和正式库写入。"""
import hashlib
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PKG = ROOT / 'outputs/audits/server-lowmem-conflict-20261215-160955/compat-build-final/M-quant-20261214-lowmem14'
RESULTS = ROOT / 'outputs/audits/three-year-gaps-20261215/engineer'
PLATFORM = 'platform/quant-factor-platform/'
COMMIT = 'cf8db51f2af546aa94ed2552dcbbc97593564d26'
PROBE = Path(__file__).with_name('verify_engineer_three_year.mjs')
UI = Path(__file__).with_name('verify_engineer_browser.mjs')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def stage(sandbox):
    """仅重建已验基线中的代码与依赖，避免把本机数据或账号配置移入测试项目。"""
    manifest = read(PKG/'code-manifest.json')
    deps = read(PKG/'dependencies.json')
    assert manifest['baseCommit'] == COMMIT
    files = manifest['files']
    assert not set(files).intersection(deps)
    track = [PLATFORM, 'skills/mquant-quant-engineer-v0/SKILL.md']
    names = subprocess.check_output(['git','ls-tree','-r','--name-only',COMMIT,'--',*track], cwd=ROOT).decode().splitlines()
    base = set(deps) | {name for name in names if name.endswith(('.mjs','.py','.js','.css','.html','SKILL.md','.schema.json'))}
    base.difference_update(files)
    # git cat-file 只读取指定提交的受控文件，无需切换工作树。
    ordered = sorted(base)
    payload = ''.join(f'{COMMIT}:{name}\n' for name in ordered).encode()
    data = subprocess.check_output(['git','cat-file','--batch'], cwd=ROOT, input=payload)
    offset = 0
    for name in ordered:
        end = data.index(b'\n',offset)
        oid, kind, size = data[offset:end].split()
        assert kind == b'blob'
        raw = data[end+1:end+1+int(size)]
        offset = end+2+int(size)
        if name in deps:
            assert deps[name] in (sha(raw),sha(raw.replace(b'\r\n',b'\n'))), name
        target = sandbox / name
        assert target.resolve().is_relative_to(sandbox)
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_bytes(raw)
    for name, meta in files.items():
        data = (PKG/'code'/name).read_bytes()
        assert sha(data) == meta['sha256'], name
        target = sandbox / name
        assert target.resolve().is_relative_to(sandbox)
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_bytes(data)
    source = ROOT/'outputs/strategy-pool-data'
    benchmark = next(r for r in read(source/'benchmark-manifest.json')['benchmarks'] if r['id'] == '000300.XSHG')
    original = source/benchmark['file']
    assert sha(original.read_bytes()) == benchmark['sha256']
    dates = [r['date'] for r in read(original)['rows'] if '2022-06-01' <= r['date'] <= '2025-12-31']
    assert dates == sorted(set(dates)) and len([d for d in dates if d >= '2023-01-01']) == 727
    (sandbox/'dates.json').write_text(json.dumps(dates), encoding='utf8')
    shutil.copyfile(PROBE,sandbox/'probe.mjs')
    shutil.copyfile(UI,sandbox/'probe-ui.mjs')
    return dict(commit=COMMIT,codeManifest=sha((PKG/'code-manifest.json').read_bytes()),codeFiles=len(files),
                dependencies=len(deps),calendarSource=benchmark['sha256'],probe=sha(PROBE.read_bytes()),
                browserProbe=sha(UI.read_bytes()),loader=sha(Path(__file__).read_bytes()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ui', action='store_true', help='通过本机无头浏览器验证生成、入池及回测页面')
    parser.add_argument('--preflight', action='store_true', help='在临时兼容包叠加本机静态预检模块，保留原部署基线')
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError('必须启用完整性断言')
    with tempfile.TemporaryDirectory(prefix='mq-e-') as temp:
        sandbox = Path(temp).resolve()
        basis = stage(sandbox)
        env = {k:v for k,v in os.environ.items() if k.upper() in {
            'PATH','PATHEXT','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','COMSPEC','LOCALAPPDATA',
            'USERPROFILE','APPDATA','LANG','LC_ALL','HOME','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMW6432'}}
        env.update(PYTHON=sys.executable,PYTHONDONTWRITEBYTECODE='1',PYTHONUTF8='1',
                   MQUANT_LOW_MEMORY='1',MQUANT_BACKTEST_CONCURRENCY='1')
        if args.preflight:
            engine = Path(PLATFORM)/'backtest'
            overlay = {}
            for file in ['python-three-year-preflight.mjs','python-runtime/inspect_history.py',
                         'python-service.mjs','three-year-inputs.mjs']:
                data = (ROOT/engine/file).read_bytes()
                (sandbox/engine/file).write_bytes(data)
                overlay[file] = sha(data)
            # 主目录与兼容安装包其他功能有差异，只移植清单调用处。
            service = sandbox/engine/'service.mjs'
            source = service.read_bytes()
            call = b'inspectThreeYearInputs(projectRoot,catalog?.list().strategies||[])'
            updated = b'inspectThreeYearInputs(projectRoot,catalog?.list().strategies||[],{definitions:getDefinitions?.()||[]})'
            assert source.count(call)==1 and updated in (ROOT/engine/'service.mjs').read_bytes()
            # 同样核验真实单次提交在替换上一次任务前阻断的路径。
            source = source.replace(call,updated)
            local = (ROOT/engine/'service.mjs').read_bytes()
            marker = b'      const pending=coordinator.start'
            begin = local.index('      // 在申请替换旧任务之前'.encode('utf8'))
            assert source.count(marker)==1
            service.write_bytes(source.replace(marker,local[begin:local.index(marker,begin)]+marker))
            overlay['service.mjs'] = sha(service.read_bytes())
            ui = sandbox/PLATFORM/'assets/data-backtest.js'
            base = ui.read_text(encoding='utf8')
            changes = (ROOT/PLATFORM/'assets/data-backtest.js').read_text(encoding='utf8')
            # 仅替换入池跳转和数据检查函数，保留兼容版的模拟盘及其他逻辑。
            for a,b,c in [('async function refreshStrategyCatalog(', 'async function refreshStrategyCatalog(', 'window.addEventListener(STRATEGY_POOL_UPDATED'),
                          ("field('check-data').addEventListener('click',async", 'async function checkSelectedData()', "field('retry').addEventListener('click', load)")]:
                assert base.count(a)==base.count(c)==changes.count(b)==changes.count(c)==1
                base=base[:base.index(a)]+changes[changes.index(b):changes.index(c)]+base[base.index(c):]
            ui.write_bytes(base.encode('utf8'))
            overlay['assets/data-backtest.js'] = sha(ui.read_bytes())
            basis['temporaryPreflightOverlay'] = overlay
            env['PROBE_PREFLIGHT'] = '1'
        if args.ui:
            env['PLAYWRIGHT_MODULE'] = os.environ.get('PLAYWRIGHT_MODULE', str(
                Path.home()/'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'))
            if os.getenv('BROWSER_EXECUTABLE'):
                env['BROWSER_EXECUTABLE'] = os.environ['BROWSER_EXECUTABLE']
        subprocess.run(['node','--max-old-space-size=384','probe.mjs'],cwd=sandbox,env=env,timeout=225,check=True)
        result = read(sandbox/'evidence.json')
        result.update(baseline=basis,localDockerCliPresent=shutil.which('docker') is not None)
        assert result['syntheticOnly'] and len(result['runs']) == 4
        RESULTS.mkdir(parents=True,exist_ok=True)
        if args.ui:
            assert len(result['ui']) == 2
        output = RESULTS/(('preflight-' if args.preflight else '')+('browser-' if args.ui else '')+'verification.json')
        scratch = output.with_suffix('.tmp')
        scratch.write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf8')
        scratch.replace(output)
        print('验收通过',output)


if __name__=='__main__':
    main()
