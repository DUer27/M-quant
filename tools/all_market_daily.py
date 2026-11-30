"""Refresh the listed Shanghai, Shenzhen and Beijing A-share raw daily archives."""
from __future__ import annotations

import argparse
import csv
import os
import shutil
import sys
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime
from pathlib import Path

from history_backfill import CHINA, Downloader, Paused, atomic, load, timestamp
from market_data_refresh import refresh_lock

LIST_SOURCES = {'sse_main', 'sse_star', 'szse', 'bse'}


def process_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name != 'nt':
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x1000, False, pid)
    if not handle:
        return ctypes.get_last_error() == 5
    try:
        code = wintypes.DWORD()
        return bool(kernel.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259
    finally:
        kernel.CloseHandle(handle)


class AllMarketDaily(Downloader):
    def __init__(self, root, config=None, limit=None):
        self.config = config or load(Path(root) / 'platform/quant-factor-platform/config/all-market-data.json', {})
        super().__init__(root, workers=int(self.config.get('max_workers', 3)),
                         interval=max(.6, float(self.config.get('source_interval_seconds', .6))))
        self.history_runtime = self.runtime
        self.runtime = self.runtime.parent / 'all-market-daily'
        self.runtime.mkdir(parents=True, exist_ok=True)
        # pythonw has no console streams; AKShare's list download progress writes
        # to stderr even when the platform itself runs entirely in background.
        if sys.stdout is None or sys.stderr is None:
            self.output_log = (self.runtime / 'worker.log').open('a', encoding='utf-8', buffering=1)
            if sys.stdout is None:
                sys.stdout = self.output_log
            if sys.stderr is None:
                sys.stderr = self.output_log
        self.state_path = self.runtime / 'status.json'
        self.control_path = self.runtime / 'control.json'
        self.lock_path = self.runtime / 'worker-lock.json'
        self.end_limit = '9999-12-31'
        self.sample_limit = limit
        self.deadline = time.monotonic() + max(.1, float(self.config.get('max_runtime_hours', 6))) * 3600
        self.state.update(schema='all-market-daily.v1', label='沪深北全部A股日线',
                          requested_end=None, coverage={'total': 0, 'processed': 0, 'fresh': 0, 'stale': 0, 'failed': 0},
                          universe_complete=False, sample=bool(limit), downloaded=0, reused=0,
                          message='正在刷新沪深北交易所A股名单和交易日历')

    def check_pause(self):
        if time.monotonic() >= self.deadline:
            self.stop.set()
        super().check_pause()

    def source_tables(self):
        previous = load(self.runtime / 'universe.json') or load(self.history_runtime / 'universe.json', {})
        stocks = super().source_tables()
        received = {s['source'] for s in self.state['source_notes'] if s['state'] == 'received' and s['rows'] > 0}
        missing = sorted(LIST_SOURCES - received)
        selected = {s['code']: s for s in stocks if s['status'] == 'listed'}
        for stock in previous.get('stocks', []):
            if stock.get('status') == 'listed' and stock.get('metadata_source') in missing and stock['code'] not in selected:
                selected[stock['code']] = stock
        previous_counts = {}
        for stock in previous.get('stocks', []):
            if stock.get('status') == 'listed':
                key = stock.get('metadata_source')
                previous_counts[key] = previous_counts.get(key, 0) + 1
        suspicious = [key for key, count in previous_counts.items() if key in LIST_SOURCES and key in received
                      and sum(s.get('metadata_source') == key for s in selected.values()) < count * .8]
        if suspicious:
            atomic(self.runtime / 'universe.json', previous)
            raise ValueError('交易所名单数量异常下降，保留此前档案，待复核：' + ','.join(suspicious))
        stocks = sorted(selected.values(), key=lambda s: s['code'])
        if not stocks:
            atomic(self.runtime / 'universe.json', previous)
            raise ValueError('未取得可更新的上市A股名单')
        if self.sample_limit:
            # Each exchange is represented in a manual smoke run whenever available.
            first = [next((s for s in stocks if s['exchange'] == ex), None) for ex in ['sh', 'sz', 'bj']]
            codes = {s['code'] for s in first if s}
            stocks = ([s for s in first if s] + [s for s in stocks if s['code'] not in codes])[:self.sample_limit]
        universe = {'schema': 'all-market-universe.v1', 'retrieved_at': timestamp(), 'target_end': self.end,
                    'complete': not missing and not self.sample_limit, 'missing_sources': missing,
                    'sources': self.state['source_notes'], 'stocks': stocks,
                    'counts': {ex: sum(s['exchange'] == ex for s in stocks) for ex in ['sh', 'sz', 'bj']}}
        atomic(self.runtime / 'universe.json', universe)
        self.state['coverage']['total'] = len(stocks)
        self.save(total=len(stocks), universe_complete=universe['complete'], universe_counts=universe['counts'],
                  missing_sources=missing, expected_date=self.end, state='running',
                  message=f'全A日线更新：沪{universe["counts"]["sh"]}只、深{universe["counts"]["sz"]}只、北{universe["counts"]["bj"]}只；校验历史档案并更新过期项目')
        return stocks

    def preserve_history(self, result, stock):
        rows, key = result
        file = self.archive / 'daily' / key / (stock['code'] + '.csv')
        if file.exists():
            with file.open(encoding='utf-8-sig', newline='') as stream:
                old_dates = {r['date'] for r in csv.DictReader(stream) if r['date'] <= self.end}
            if old_dates - {r['date'] for r in rows}:
                raise ValueError('来源返回的历史出现缩短或缺行，保留原文件，等待复核')
        return rows, key

    def sina(self, stock):
        return self.preserve_history(super().sina(stock), stock)

    def tencent(self, stock):
        return self.preserve_history(super().tencent(stock), stock)

    def one(self, stock):
        self.check_pause()
        path = self.runtime / 'receipts' / (stock['code'] + '.json')
        previous = load(path, {})
        if not previous:
            seed = load(self.history_runtime / 'receipts' / path.name, {})
            if seed.get('state') == 'downloaded':
                atomic(path, seed)
                previous = seed
        # A successful download with an old final bar is still pending. A bounded
        # later attempt must actually recheck its source, rather than reuse it.
        if previous.get('state') == 'downloaded' and previous.get('last_date', '') < self.end:
            path.unlink(missing_ok=True)
        result = super().one(stock)
        state = ('fresh' if result.get('last_date') == self.end else 'stale') if result['state'] == 'downloaded' else 'failed'
        return {'code': stock['code'], 'name': stock['name'], 'exchange': stock['exchange'], 'state': state,
                'data_date': result.get('last_date'), 'rows': result.get('rows', 0),
                'source': result.get('source'), 'reused': bool(result.get('reused')),
                'reason': '最新交易日无有效K线；可能停牌或来源缺失，尚未确认' if state == 'stale' else
                          '; '.join(e['reason'] for e in result.get('errors', []))}

    def run_locked(self):
        if process_alive(load(self.history_runtime / 'worker-lock.json', {}).get('pid')):
            self.save(state='waiting', finished_at=timestamp(), message='历史全量补采正在写档案，全A日更等待其结束')
            return 0
        if shutil.disk_usage(self.root).free < 8 * 1024**3:
            self.save(state='failed', finished_at=timestamp(), message='可用磁盘不足8GB，未更新全A档案')
            return 1
        atomic(self.lock_path, {'pid': os.getpid(), 'run_id': self.state['run_id'], 'started_at': timestamp()})
        self.save()
        beating = threading.Thread(target=self.heartbeat, daemon=True)
        beating.start()
        results, last_save = [], 0
        try:
            self.check_pause()
            stocks = iter(self.source_tables())
            with ThreadPoolExecutor(max_workers=self.workers) as executor:
                pending = {}
                def submit():
                    if self.paused():
                        return
                    stock = next(stocks, None)
                    if stock:
                        pending[executor.submit(self.one, stock)] = stock
                for _ in range(self.workers):
                    submit()
                while pending:
                    done, _ = wait(pending, timeout=2, return_when=FIRST_COMPLETED)
                    for future in done:
                        stock = pending.pop(future)
                        try:
                            result = future.result()
                        except Paused:
                            continue
                        except Exception as error:
                            result = {'code': stock['code'], 'name': stock['name'], 'state': 'failed', 'reason': str(error)[:300]}
                        results.append(result)
                        with self.lock:
                            count = self.state['coverage']
                            count['processed'] += 1
                            count[result['state']] += 1
                            self.state['processed'] = count['processed']
                            self.state['reused'] += int(result.get('reused', False))
                            self.state['downloaded'] += int(result['state'] != 'failed' and not result.get('reused'))
                            if result['state'] != 'fresh':
                                self.state['recent_failures'] = (self.state['recent_failures'] + [result])[-20:]
                            if time.monotonic() - last_save >= 1 or count['processed'] == count['total']:
                                self.save(message=f'全A日线：已检查{count["processed"]}/{count["total"]}只；最新{count["fresh"]}只，日期待核实{count["stale"]}只，失败{count["failed"]}只')
                                last_save = time.monotonic()
                        submit()
            count = self.state['coverage']
            ready = self.state['universe_complete'] and count['fresh'] == count['total'] and not self.paused()
            state = 'paused' if self.paused() else 'ready' if ready else 'partial'
            atomic(self.runtime / 'results.json', {'run_id': self.state['run_id'], 'expected_date': self.end, 'stocks': results})
            self.save(state=state, finished_at=timestamp(), checked_date=self.end,
                      message=f'全A日线本轮检查{count["processed"]}/{count["total"]}只；截至{self.end}已更新{count["fresh"]}只，日期待核实{count["stale"]}只、失败{count["failed"]}只。' +
                              ('交易所名单有来源未确认，暂不宣称全市场覆盖。' if not self.state['universe_complete'] else '') +
                              ('任务暂停，已完成文件保留。' if self.paused() else ''))
        except Paused:
            self.save(state='paused', finished_at=timestamp(), message='全A更新已暂停；已完成档案保留')
        except Exception as error:
            self.save(state='failed', finished_at=timestamp(), message='全A更新中断：' + str(error)[:500])
        finally:
            self.stop.set()
            atomic(self.runtime / 'runs' / (self.state['run_id'] + '.json'), self.state)
            for context in self.contexts:
                try:
                    context.close()
                except Exception:
                    pass
            if load(self.lock_path, {}).get('run_id') == self.state['run_id']:
                self.lock_path.unlink(missing_ok=True)
        return int(self.state['state'] == 'failed')

    def run(self):
        try:
            with refresh_lock(self.runtime):
                try:
                    with refresh_lock(self.archive):
                        return self.run_locked()
                except RuntimeError:
                    self.save(state='waiting', finished_at=timestamp(), message='历史档案写入锁被另一任务占用，等待下一次检查')
                    return 0
        except RuntimeError:
            # Another process owns the actual OS lock. Preserve its status.
            return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True)
    parser.add_argument('--limit', type=int, help='仅供人工来源抽查；抽查不会标为全A完成')
    args = parser.parse_args()
    return AllMarketDaily(args.root, limit=args.limit).run()


if __name__ == '__main__':
    result = main()
    # MiniRacer owns native worker threads. All files are committed above.
    os._exit(result)
