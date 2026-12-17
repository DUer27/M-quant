"""Provider fault tests use local fixtures only, never public request endpoints."""
import json
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from market_data_sources import DailySourceLag, SourceManager


class FakeSession:
    def __init__(self):
        self.closed = False

    def close(self):
        self.closed = True


class ProviderTests(unittest.TestCase):
    def setUp(self):
        self.runtime = Path(tempfile.mkdtemp(prefix="mquant-sources-"))
        self.time = 1000.0
        self.calls = []

    def sleep(self, delay):
        self.time += delay

    def manager(self, fetch, **kwargs):
        return SourceManager({"source_failure_threshold": 2, "source_cooldown_seconds": 30}, fetch,
                             self.runtime, "fixture", clock=lambda: self.time,
                             monotonic=lambda: self.time, sleep=self.sleep,
                             session_factory=FakeSession, **kwargs)

    def fetch(self, source, code, name, start, end, timeout, session):
        self.calls.append((source, session))
        if source == "eastmoney":
            raise ConnectionError("fixture connection failure")
        return {"source": source, "code": code}

    def get(self, manager, retries=0):
        return manager.fetch("000001", "fixture", "2024-01-01", "2026-11-24", 1, retries)

    def test_fallback_reorders_and_reuses_worker_connection(self):
        with self.manager(self.fetch) as manager:
            self.assertEqual(self.get(manager)["source"], "tencent")
            self.get(manager)
            self.assertEqual([source for source, _ in self.calls], ["eastmoney", "tencent", "tencent"])
            self.assertEqual(len({id(session) for _, session in self.calls}), 1)
            self.assertGreaterEqual(manager.summary()["tencent"]["wait_seconds"], 0.6 - 1e-6)
        self.assertTrue(self.calls[0][1].closed)
        events = [json.loads(row) for row in (self.runtime / "requests/fixture.jsonl").read_text().splitlines()]
        self.assertEqual(len(events), 3)
        self.assertFalse(events[0]["ok"])
        self.assertNotIn("fixture connection failure", json.dumps(events))

    def test_circuit_cooldown_and_single_recovery_probe(self):
        with self.manager(self.fetch) as manager:
            self.get(manager, retries=1)
            self.assertFalse(manager.claim("eastmoney"))
            self.time += 31
            self.assertEqual(manager.order()[0], "eastmoney")
            self.assertTrue(manager.claim("eastmoney"))
            self.assertFalse(manager.claim("eastmoney"))
            manager.record("eastmoney", "000001", 1, self.time, 0)
            self.assertTrue(manager.claim("eastmoney"))
            self.assertEqual(manager.health["eastmoney"]["consecutive_failures"], 0)

    def test_validation_failure_tries_another_source(self):
        def fetch(source, *args):
            return {"source": source}
        def validate(frame, code):
            if frame["source"] == "eastmoney":
                raise ValueError("fixture invalid OHLC")
            return frame
        with self.manager(fetch, validator=validate) as manager:
            self.assertEqual(self.get(manager)["source"], "tencent")
            self.assertEqual(manager.summary()["eastmoney"]["failures"], 1)

    def test_yesterdays_failure_does_not_permanently_demote_a_fast_source(self):
        with self.manager(self.fetch) as manager:
            manager.health["eastmoney"].update(failures=1, last_failure_at=self.time,
                                               last_error="ConnectionError", latency_ewma=.2)
            self.assertNotEqual(manager.order()[0], "eastmoney")
            self.time += 86400
            self.assertEqual(manager.order()[0], "eastmoney")
            self.assertIsNone(manager.summary()["eastmoney"]["last_error"])
            self.assertEqual(manager.health["eastmoney"]["failures"], 1)

    def test_lag_is_recorded_without_retry_or_breaker_and_falls_back(self):
        def fetch(source, *args):
            self.calls.append(source)
            if source == "eastmoney":
                raise DailySourceLag("2026-11-23", "2026-11-24")
            return source
        with self.manager(fetch) as manager:
            self.assertEqual(self.get(manager, retries=2), "tencent")
            self.assertEqual(self.calls, ["eastmoney", "tencent"])
            self.assertEqual(manager.order()[0], "tencent")
            self.assertTrue(manager.claim("eastmoney"))
            source = manager.summary()["eastmoney"]
            self.assertEqual((source["lagged"], source["successes"], source["failures"]), (1, 0, 0))
            self.assertEqual(source["last_lag"], {"code": "000001", "at": 1000.0,
                                                  "latest_date": "2026-11-23", "target_date": "2026-11-24"})
            self.assertNotIn("last_success_at", manager.health["eastmoney"])
            self.assertNotIn("last_failure_at", manager.health["eastmoney"])
        event = json.loads((self.runtime / "requests/fixture.jsonl").read_text(encoding="utf-8").splitlines()[0])
        self.assertFalse(event["ok"])
        self.assertEqual(event["state"], "lagging")
        self.assertEqual(event["latest_date"], "2026-11-23")
        self.assertEqual(event["target_date"], "2026-11-24")
        with self.manager(fetch) as reopened:
            self.assertEqual(reopened.health["eastmoney"]["last_lag"], source["last_lag"])

    def test_all_sources_behind_target_never_deliver_an_old_bar_or_trip_the_breaker(self):
        def fetch(*args):
            raise DailySourceLag("2026-11-23", "2026-11-24")
        with self.manager(fetch) as manager:
            for _ in range(3):
                with self.assertRaisesRegex(RuntimeError, "2026-11-23.*2026-11-24"):
                    self.get(manager, retries=2)
            for stats in manager.summary().values():
                self.assertEqual((stats["requests"], stats["lagged"], stats["blocked_until"]), (3, 3, 0))

    def test_page_calls_obey_common_gate_and_late_responses_do_not_clear_other_workers_denial(self):
        with self.manager(self.fetch) as manager:
            session = manager.session()
            manager.wait("tencent")
            session.wait_for_daily_page("tencent")
            self.assertAlmostEqual(self.time, 1000.6)
            manager.health["tencent"]["blocked_until"] = self.time + 30
            manager.record("tencent", "000001", 1, self.time, 0, DailySourceLag("2026-11-23", "2026-11-24"))
            self.assertFalse(manager.claim("tencent"))
            self.assertEqual(manager.summary()["tencent"]["extra_requests"], 1)
            self.assertAlmostEqual(manager.summary()["tencent"]["wait_seconds"], .6)

    def test_all_failures_are_bounded_and_circuit_is_persisted(self):
        def fail(*args):
            raise TimeoutError("fixture timeout")
        with self.manager(fail) as manager:
            with self.assertRaises(RuntimeError):
                self.get(manager, retries=9)
            self.assertEqual(sum(x["requests"] for x in manager.summary().values()), 6)
        with self.manager(fail) as manager:
            with self.assertRaises(RuntimeError):
                self.get(manager)
            self.assertEqual(sum(x["requests"] for x in manager.summary().values()), 0)

    def test_each_thread_owns_its_session(self):
        barrier = threading.Barrier(2)
        with self.manager(lambda *args: {}) as manager:
            def worker(_):
                session = manager.session()
                barrier.wait(timeout=5)
                self.assertIs(session, manager.session())
                return session
            with ThreadPoolExecutor(max_workers=2) as executor:
                sessions = list(executor.map(worker, range(2)))
            self.assertIsNot(sessions[0], sessions[1])
        self.assertTrue(all(session.closed for session in sessions))

    def test_rate_limit_honors_retry_after_and_uses_fallback(self):
        def fetch(source, *args):
            if source == "eastmoney":
                response = requests.Response()
                response.status_code = 429
                response.headers["Retry-After"] = "120"
                raise requests.HTTPError("fixture rate limit", response=response)
            return {"source": source}
        with self.manager(fetch) as manager:
            self.assertEqual(self.get(manager, retries=1)["source"], "tencent")
            self.assertEqual(manager.summary()["eastmoney"]["requests"], 1)
            self.assertGreaterEqual(manager.health["eastmoney"]["blocked_until"], 1120)


if __name__ == "__main__":
    unittest.main()
