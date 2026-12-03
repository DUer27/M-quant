"""Exercise selected-provider acquisition with isolated runtimes and HTTP fixtures."""
import hashlib
import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from market_data_refresh import CHINA

import research_market_data as worker


class ResearchMarketDataTests(unittest.TestCase):
    def setUp(self):
        self.fake_time = 0
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.job_dir = self.root / "outputs/research-market-data/jobs/fixture"
        self.job_dir.mkdir(parents=True)
        self.dates = ["2025-01-02", "2025-01-03", "2025-01-06", "2025-01-07"]
        self.now = datetime(2025, 1, 6, 16, 29, tzinfo=CHINA)
        cache = self.root / "outputs/live-market-data/calendar.json"
        cache.parent.mkdir(parents=True)
        cache.write_text(json.dumps(dict(source="akshare.tool_trade_date_hist_sina", fetched_on="2025-01-06", dates=self.dates)))
        self.request = dict(scope="factor-activity", source="sina", sourceLabel="新浪", stocks=[
            dict(code="000001", name="甲"), dict(code="600000", name="乙")],
            startDate="2025-01-02", requestedAsOf=None, completedBarAfter="16:30", minHistoryDays=1,
            timeout=3, requireAmount=False, snapshotId="md_e45767e9-b02d-4085-8034-95bc59882ab4",
            requestHash="e"*64, poolHash=hashlib.sha256(b"000001\n600000").hexdigest())

    def fetch(self, source, code, name, start, end, timeout, session):
        return pd.DataFrame([dict(date=d, code=code, name=name, open=11, high=14, low=9,
                                  close=13, volume=112, amount=None, adjust="qfq",
                                  source=source+".daily.qfq") for d in self.dates if start <= d <= end])

    def advance(self, seconds):
        self.fake_time += seconds

    def collect(self, fetcher=None):
        return worker.collect(self.root, self.job_dir, self.request, now=self.now, fetcher=fetcher or self.fetch,
                              clock=lambda: self.fake_time, sleep=self.advance)

    def test_chosen_source_and_completed_bar_cutoff_are_preserved(self):
        result = self.collect()
        self.assertEqual(result["state"], "succeeded")
        candidate = self.job_dir / "candidate"
        manifest = json.loads((candidate/"manifest.json").read_text())
        frame = pd.read_csv(candidate/manifest["dataPath"])
        self.assertEqual(set(frame.source), {"sina.daily.qfq"})
        self.assertEqual((manifest["lastDate"], manifest["rows"], manifest["assets"]), ("2025-01-03", 4, 2))
        self.assertTrue(frame.amount.isna().all())
        self.assertEqual(json.loads((candidate/"calendar.json").read_text())["dates"], self.dates[:2])
        self.assertEqual(manifest["dataHash"], hashlib.sha256((candidate/"daily.csv").read_bytes()).hexdigest())

    def test_partial_failure_no_candidate_no_provider_fallback_or_url_leak(self):
        calls = []
        def fetch(*args):
            source, code = args[:2]
            calls.append((source, code))
            if code == "600000":
                raise OSError("connection https://username:secret@example.com")
            return self.fetch(*args)
        self.request["source"] = "eastmoney"
        result = self.collect(fetch)
        self.assertCountEqual(calls, [("eastmoney","000001"),("eastmoney","600000")])
        self.assertEqual(result["state"], "failed")
        progress = result["progress"]
        self.assertEqual((progress["completed"],progress["failed"],progress["failures"][0]["code"]), (1,1,"600000"))
        self.assertNotIn("secret", json.dumps(result))
        self.assertFalse((self.job_dir/"candidate").exists())

    def test_historical_asof_uses_preceding_exchange_session(self):
        self.request["requestedAsOf"] = "2025-01-04"
        self.now = datetime(2025,1,6,18,tzinfo=CHINA)
        self.collect()
        manifest = json.loads((self.job_dir/"candidate/manifest.json").read_text())
        self.assertEqual((manifest["targetDate"], manifest["requestedAsOf"]), ("2025-01-03","2025-01-04"))

    def test_source_mismatch_and_missing_required_amount_reject_all(self):
        for variant in ("wrong-provider", "missing-amount"):
            with self.subTest(variant=variant):
                self.request["requireAmount"] = variant == "missing-amount"
                def fetch(*args):
                    frame = self.fetch(*args)
                    if variant == "wrong-provider": frame["source"] = "tencent.daily.qfq"
                    return frame
                self.assertEqual(self.collect(fetch)["state"], "failed")
                self.assertFalse((self.job_dir/"candidate").exists())

    def test_tencent_requires_qfqday_even_when_day_is_available(self):
        session = Mock()
        stock = {"day": [["2025-01-03",1,2,2,1,100]]}
        session.get.return_value.json.return_value = {"data":{"sz000001":stock}}
        args = ("tencent","000001","甲","2025-01-02","2025-01-03",3,session)
        with self.assertRaisesRegex(ValueError, "qfqday|前复权"):
            worker.fetch_selected(*args)
        stock["qfqday"] = [["2025-01-03",10,12,13,8,42]]
        frame = worker.fetch_selected(*args)
        self.assertEqual(float(frame.close.iloc[0]), 12)
        self.assertTrue(pd.isna(frame.amount.iloc[0]))

    def test_tencent_short_windows_do_not_mix_adjustment_anchors(self):
        # Different Tencent end dates can give different QFQ reference prices.
        # A boundary conflict must reject the series rather than splice incompatible prices.
        session = Mock()
        def get(url, params, **kwargs):
            symbol, _, since, until, _, _ = params["param"].split(",")
            assert symbol == "sz000001"
            all_days = ["2024-12-27", "2024-12-30", "2024-12-31", "2025-01-02", "2025-01-03"]
            quote = 10 if until <= "2024-12-31" else 20
            rows = [[d,quote,quote,quote,quote,42] for d in all_days if since <= d <= until]
            response = Mock()
            response.json.return_value = {"data": {symbol: {"qfqday": rows}}}
            return response
        session.get.side_effect = get
        with self.assertRaisesRegex(ValueError, "复权|衔接"):
            worker.fetch_selected("tencent","000001","甲","2024-12-27","2025-01-03",3,session)

    def test_sina_subprocess_timeout_reports_cause_without_provider_traceback(self):
        def fetch(*args):
            # The existing Sina adapter wraps the child's stderr in a ValueError.
            raise ValueError("Traceback... requests.exceptions.ReadTimeout: token=secret")
        result = self.collect(fetch)
        self.assertEqual(result["state"], "failed")
        self.assertTrue(all("超时" in row["error"] for row in result["progress"]["failures"]))
        self.assertNotIn("secret", json.dumps(result))

    def test_eastmoney_checks_returned_security_code_and_market_before_labelling_rows(self):
        args = ("eastmoney", "000001", "平安银行", "2025-01-02", "2025-01-03", 3)
        row = "2025-01-03,10,11,12,9,100,23456,1,1,1,1"
        for code, market in (("600519", 1), ("000002", 0), ("000001", 1), (None, 0), ("000001", None)):
            with self.subTest(code=code, market=market):
                session = Mock()
                session.get.return_value.json.return_value = {"rc":0, "data":{"code":code, "market":market, "klines":[row]}}
                with self.assertRaisesRegex(ValueError, "代码|市场|身份"):
                    worker.fetch_selected(*args, session)
        session = Mock()
        session.get.return_value.json.return_value = {"rc":0, "data":{"code":"000001", "market":0, "klines":[row]}}
        frame = worker.fetch_selected(*args, session)
        self.assertEqual((frame.iloc[0]["code"], int(frame.iloc[0]["amount"])), ("000001", 23456))
        params = session.get.call_args.kwargs["params"]
        self.assertEqual((params["secid"], params["fqt"]), ("0.000001", "1"))

    def test_tencent_leading_empty_qfq_window_with_later_real_bars(self):
        session = Mock()
        symbol = "sh688411"
        rows = [["2025-01-02",11,12,13,10,42], ["2025-01-03",12,13,14,11,43]]
        req = {**self.request, "stocks":[{"code":"688411", "name":"样本"}], "source":"tencent",
               "sourceLabel":"腾讯", "startDate":"2024-01-01", "minHistoryDays":2,
               "poolHash": hashlib.sha256(b"688411").hexdigest()}
        responses = []
        def get(url, params, **kwargs):
            _, _, since, until, _, _ = params["param"].split(",")
            responses.append(until)
            reply = Mock()
            reply.json.return_value = {"code":0, "data":{symbol:{"qfqday":[r for r in rows if since <= r[0] <= until]}}}
            return reply
        session.get.side_effect = get
        def fetch(source, code, name, start, end, timeout, _session):
            return worker.fetch_selected(source, code, name, start, end, timeout, session)
        result = worker.collect(self.root, self.job_dir, req, now=self.now, fetcher=fetch)
        self.assertEqual(result["state"], "succeeded", result)
        self.assertEqual(responses, ["2024-12-31", "2025-01-03"])
        manifest = json.loads((self.job_dir/"candidate/manifest.json").read_text())
        self.assertEqual((manifest["rows"], manifest["firstDate"], manifest["targetDate"]), (2,"2025-01-02","2025-01-03"))
        for changed, expected in (({"minHistoryDays":3, "requestedAsOf":"2025-01-03"}, "历史不足"), ({"requestedAsOf":"2025-01-06"}, "目标交易日")):
            self.now = datetime(2025,1,6,18,tzinfo=CHINA)
            result = worker.collect(self.root, self.job_dir, {**req, **changed}, now=self.now, fetcher=fetch)
            self.assertEqual(result["state"], "failed")
            self.assertIn(expected, result["progress"]["failures"][0]["error"])

    def test_tencent_provider_error_and_unadjusted_first_window_cannot_be_skipped(self):
        symbol = "sh688411"
        row = ["2024-12-31",1,2,2,1,10]
        for payload in ({"code":-1,"data":{symbol:{"qfqday":[row]}}},
                        {"code":0,"data":{symbol:{"qfqday":[], "day":[row]}}},
                        {"code":0,"data":{"sz000001":{"qfqday":[]}}}):
            with self.subTest(payload=payload):
                session = Mock()
                session.get.return_value.json.return_value = payload
                with self.assertRaises(ValueError):
                    worker.fetch_selected("tencent","688411","样本","2024-01-01","2025-01-03",3,session)
                self.assertEqual(session.get.call_count, 1)

    def test_historical_asof_cold_calendar_coverage_uses_requested_day(self):
        from unittest.mock import patch
        (self.root/"outputs/live-market-data/calendar.json").unlink()
        self.request["requestedAsOf"] = "2025-01-04"
        self.now = datetime(2026,12,2,18,tzinfo=CHINA)
        with patch("akshare.tool_trade_date_hist_sina", return_value=pd.DataFrame({"trade_date":self.dates})):
            result = self.collect()
            self.assertEqual(result["state"], "succeeded")
            manifest = json.loads((self.job_dir/"candidate/manifest.json").read_text())
            self.assertEqual(manifest["targetDate"], "2025-01-03")
            self.request["requestedAsOf"] = None
            with self.assertRaisesRegex(ValueError, "日历"):
                self.collect()

    def test_shared_request_spacing_and_one_same_source_retry(self):
        import requests
        self.fake_time = 0
        attempts = []
        self.request.update(source="eastmoney", sourceIntervalSeconds=0.8, retries=1)
        def fetch(*args):
            source, code = args[:2]
            first = not any(entry[1] == code for entry in attempts)
            attempts.append((source, code, self.fake_time))
            if first:
                raise requests.ConnectionError("dropped")
            return self.fetch(*args)
        result = self.collect(fetch)
        self.assertEqual(set(a[0] for a in attempts), {"eastmoney"})
        self.assertEqual([round(a[2], 2) for a in attempts], [0, 0.8, 1.6, 2.4])
        self.assertEqual(result["state"], "succeeded")
        self.assertEqual(result["progress"]["completed"], 2)

    def test_only_transient_provider_errors_get_one_retry(self):
        import requests
        self.request.update(stocks=self.request["stocks"][:1], retries=1)
        def http(status):
            response = requests.Response()
            response.status_code = status
            return requests.HTTPError("sensitive endpoint", response=response)
        cases = [(http(429),2), (http(503),2), (requests.ReadTimeout(),2),
                 (ValueError("requests.exceptions.ReadTimeout: private"),2),
                 (ValueError("requests.exceptions.HTTPError: 503 Server Error: private"),2),
                 (http(403),1), (worker.ResearchError("股票代码与请求不符。"),1),
                 (worker.ResearchError("腾讯未返回 qfqday。"),1)]
        for error, want in cases:
            with self.subTest(error=error):
                fetch = Mock(side_effect=error)
                result = self.collect(fetch)
                self.assertEqual(fetch.call_count, want)
                self.assertEqual(result["state"], "failed")
                self.assertEqual(result["progress"]["failed"],1)
                self.assertFalse((self.job_dir/"candidate").exists())
                self.assertNotIn("private", json.dumps(result))
        self.request["retries"] = 0
        fetch = Mock(side_effect=requests.ConnectionError("private"))
        self.assertEqual(self.collect(fetch)["state"], "failed")
        self.assertEqual(fetch.call_count, 1)

    def test_real_tencent_adapter_retries_only_the_affected_annual_http_request(self):
        from unittest.mock import patch
        import requests
        symbol = "sz000001"
        annual_ends = []
        self.request.update(source="tencent", stocks=self.request["stocks"][:1],
                            startDate="2024-01-01", sourceIntervalSeconds=0.8, retries=1)
        def respond(url, params, **kwargs):
            self.assertIn("gtimg.cn/", url)
            until = params["param"].split(",")[3]
            annual_ends.append((until, round(self.fake_time, 2)))
            reply = requests.Response()
            reply.url = url
            reply.status_code = 503 if len(annual_ends) == 2 else 200
            bars = [] if until == "2024-12-31" else [["2025-01-03", 10, 11, 12, 9, 42]]
            reply._content = json.dumps({"code":0, "data":{symbol:{"qfqday":bars}}}).encode()
            return reply
        with patch("requests.Session.get", side_effect=respond):
            result = worker.collect(self.root, self.job_dir, self.request, now=self.now,
                                    clock=lambda:self.fake_time, sleep=self.advance)
        self.assertEqual(result["state"], "succeeded", result)
        self.assertEqual(annual_ends,[("2024-12-31",0), ("2025-01-03",0.8), ("2025-01-03",1.6)])
        self.assertEqual(result["progress"]["completed"],1)

    def run_sina_akshare_fixture(self, repeat_error=False):
        """Only the HTTP transport and native JS decoder are replaced in this test."""
        import os
        import requests
        from unittest.mock import patch
        from akshare.stock.cons import (zh_sina_a_stock_amount_url, zh_sina_a_stock_hist_url,
                                        zh_sina_a_stock_qfq_url)

        # Existing and revised worker subprocesses must both remain fully offline.
        fixture = self.root / "offline"
        fixture.mkdir()
        (fixture / "sitecustomize.py").write_text(
            "import requests, py_mini_racer\n"
            "def offline(self, request, **kwargs):\n"
            "    response = requests.Response()\n"
            "    response.status_code, response.url, response._content = 503, request.url, b'unavailable'\n"
            "    return response\n"
            "requests.sessions.Session.send = offline\n"
            "class Decoder:\n"
            "    def eval(self, script): pass\n"
            "    def call(self, name, content):\n"
            "        assert content == 'encoded'\n"
            "        return [dict(date='2025-01-03', open=20, high=26, low=18, close=24, volume=1200, amount=4567)]\n"
            "py_mini_racer.MiniRacer = Decoder\n")
        records = []
        urls = {}
        for symbol in ("sz000001","sh600000"):
            for key, template in (("prices", zh_sina_a_stock_hist_url), ("shares", zh_sina_a_stock_amount_url),
                                  ("factor", zh_sina_a_stock_qfq_url)):
                urls[template.format(symbol,symbol)] = (symbol, key)
        texts = {"prices": 'var data="encoded";', "shares": '[{"date":"2024-01-01","amount":100}]',
                 "factor": "var factors={'data': [['2024-01-01','2']]}\n"}

        def send(session, request, **kwargs):
            symbol, key = urls[request.url]
            previous = sum(1 for item in records if item[:2] == (symbol,key))
            records.append((symbol,key, round(self.fake_time,2)))
            status = 503 if symbol == "sz000001" and key == "prices" and (not previous or repeat_error) else 200
            response = requests.Response()
            response.status_code, response.url = status, request.url
            response._content = (texts[key] if status == 200 else "unavailable").encode()
            return response
        self.request.update(sourceIntervalSeconds=0.8,retries=1)
        envpath = os.pathsep.join([str(fixture), os.getenv("PYTHONPATH", "")])
        with patch.dict(os.environ, {"PYTHONPATH":envpath}), patch("requests.sessions.Session.send", send):
            result = worker.collect(self.root,self.job_dir,self.request,now=self.now,
                                    clock=lambda:self.fake_time,sleep=self.advance)
        return result, records

    def test_real_sina_akshare_adjustment_retries_one_get_and_paces_every_endpoint_across_stocks(self):
        result, records = self.run_sina_akshare_fixture()
        self.assertEqual(result["state"], "succeeded", result)
        self.assertEqual([row[2] for row in records], [0,0.8,1.6,2.4,3.2,4.0,4.8])
        self.assertCountEqual([row[:2] for row in records],
                              [("sz000001","prices"),("sz000001","prices"),("sz000001","shares"),
                               ("sz000001","factor"),("sh600000","prices"),("sh600000","shares"),("sh600000","factor")])
        frame = pd.read_csv(self.job_dir/"candidate/daily.csv",dtype={"code":str})
        self.assertEqual(frame.code.tolist(), ["000001","600000"])
        self.assertEqual(frame.date.tolist(), ["2025-01-03"] * 2)
        self.assertEqual(frame.iloc[0][["open","high","low","close","volume","amount"]].tolist(),
                         [10,13,9,12,12,4567])
        self.assertEqual(frame.source.tolist(), ["sina.daily.qfq"] * 2)

    def test_real_sina_akshare_two_503_responses_leave_no_candidate(self):
        self.request["stocks"] = self.request["stocks"][:1]
        result, records = self.run_sina_akshare_fixture(repeat_error=True)
        self.assertEqual(result["state"], "failed")
        self.assertEqual(records, [("sz000001","prices",0), ("sz000001","prices",0.8)])
        self.assertEqual(result["progress"]["failures"][0]["error"], "来源返回 HTTP 503。")
        self.assertFalse((self.job_dir/"candidate").exists())
