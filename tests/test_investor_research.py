import json
import hashlib
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pandas as pd
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
try:
    import investor_research as research
except ModuleNotFoundError as exc:
    if exc.name != "investor_research":
        raise
    research = None


def plan(template="low_volatility", **settings):
    return dict(schema="investor-plan.v1", templateId=template, title="规则", idea="量价观察",
                holdDays=3, lookback=5, volumeRatio=1.5, moveThreshold=.08, feeRate=.001,
                slippage=.002, maxPositions=2, assumptions=[], rules=[]) | settings


class ResearchTest(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(research, "Fixed-rule research engine has not been implemented")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.live = self.root / "outputs/live-market-data"
        self.snapshot = self.live / "snapshots/release/daily-qfq.csv"
        self.snapshot.parent.mkdir(parents=True)
        self.days = pd.bdate_range("2024-01-02", periods=306).strftime("%Y-%m-%d").tolist()
        self.codes = [f"00000{i}" for i in range(1, 6)]
        self.rows = pd.DataFrame([
            dict(date=day, code=code, name="股票" + code, open=100, high=101,
                 low=99, close=100, volume=100, source="sina.daily.qfq",
                 security=code + ".XSHE", adjust="qfq")
            for code in self.codes for day in self.days[:300]
        ])
        pool_hash = hashlib.sha256("\n".join(sorted(self.codes)).encode()).hexdigest()
        self.meta = dict(snapshot=str(self.snapshot), stocks=5, adjust="qfq", volume_unit="hands",
                         data_date=self.days[299], source_counts={"sina.daily.qfq": 5}, pool_hash=pool_hash)
        (self.live / "calendar.json").write_text(json.dumps(dict(
            source="akshare.tool_trade_date_hist_sina", dates=self.days)))
        self.publish()
        self.clock = self.enterContext(patch("investor_research.datetime", wraps=datetime))
        self.now_at(299)

    def now_at(self, i, hour=19):
        self.clock.now.return_value = datetime.fromisoformat(self.days[i]).replace(
            hour=hour, tzinfo=ZoneInfo("Asia/Shanghai"))

    def publish(self):
        self.rows.to_csv(self.snapshot, index=False)
        self.meta["rows"] = len(self.rows)
        (self.live / "status.json").write_text(json.dumps(dict(
            label="测试股票池", last_success=self.meta)))

    def bar(self, day, code, **prices):
        for key, value in prices.items():
            self.rows.loc[(self.rows.date == self.days[day]) & (self.rows.code == code), key] = value

    def report(self, **settings):
        return research.run_research(self.root, plan(**settings))

    def test_four_templates_enter_after_the_signal(self):
        for template in ["volume_breakout", "pullback_breakout", "reversal", "low_volatility"]:
            with self.subTest(template=template):
                original = self.rows.copy()
                code = self.codes[0]
                if template == "pullback_breakout":
                    for day in range(208, 213):
                        self.bar(day, code, volume=40)
                    self.bar(212, code, close=90, low=89)
                if template == "reversal":
                    # A five-day *prior* return uses closes at t-6 and t-1.
                    self.bar(207, code, close=110, high=111)
                self.bar(213, code, open=101, close=102, high=103, volume=200)
                self.bar(214, code, open=110, high=111)
                self.bar(216, code, close=121, high=122)
                self.publish()
                r = self.report(template=template)
                self.assertEqual("completed", r["status"])
                trade = r["trades"][0]
                self.assertEqual((code, self.days[213], self.days[214], self.days[216]),
                                 tuple(trade[k] for k in ["code", "signalDate", "entryDate", "exitDate"]))
                self.assertEqual((110, 121), (trade["entryPrice"], trade["exitPrice"]))
                self.assertAlmostEqual(.1, trade["grossReturn"])
                self.assertAlmostEqual(121 * .997 / (110 * 1.003) - 1, trade["netReturn"])
                self.rows = original

    def test_future_price_perturbation_preserves_selection_and_costs_match_benchmark(self):
        for code in reversed(self.codes):
            self.bar(213, code, close=103, high=104)
            self.bar(214, code, open=110, high=111)
            self.bar(216, code, close=121, high=122)
        self.publish()
        r = self.report()
        first = r["periods"][0]
        self.assertAlmostEqual(first["netReturn"], first["benchmarkReturn"])
        trades = [t for t in r["trades"] if t["signalDate"] == self.days[213]]
        self.assertEqual(self.codes[:2], [t["code"] for t in trades])
        self.assertEqual([.5, .5], [t["weight"] for t in trades])
        self.bar(216, self.codes[-1], close=1000, high=1001)
        self.publish()
        changed = self.report()
        self.assertEqual(trades, [t for t in changed["trades"] if t["signalDate"] == self.days[213]])
        self.assertNotEqual(first["benchmarkReturn"], changed["periods"][0]["benchmarkReturn"])
        self.assertEqual(self.days[209], r["validation"]["trainEnd"])
        self.assertEqual(self.days[213], r["validation"]["testStart"])
        self.assertEqual(3, r["validation"]["embargoDays"])
        self.assertEqual(28, r["metrics"]["independentPeriods"])
        self.assertEqual(4, r["validation"]["blockLength"])
        self.assertEqual(r["validation"]["activeSignalPeriods"] + r["validation"]["cashPeriods"], 28)
        self.assertAlmostEqual(r["validation"]["cashPeriods"] / 28, r["validation"]["averageCashWeight"])
        self.assertEqual(1, r["series"][0]["strategy"])
        self.assertAlmostEqual(r["series"][-1]["strategy"] - 1, r["metrics"]["totalReturn"])
        self.assertGreater(r["metrics"]["fees"], 0)
        for earlier, later in zip(r["periods"], r["periods"][1:]):
            self.assertLess(earlier["exitDate"], later["entryDate"])

    def test_missing_holding_bar_skips_entire_matched_batch_and_discloses_code(self):
        self.bar(213, self.codes[0], high=104, close=103)
        self.rows = self.rows.loc[~((self.rows.code == self.codes[-1]) & (self.rows.date == self.days[215]))]
        self.publish()
        p = research.preflight(self.root, plan())
        self.assertEqual("ready", p["status"])
        self.assertIn(self.days[215], next(g["dates"] for g in p["data"]["gaps"] if g["code"] == self.codes[-1]))
        r = self.report()
        skipped = next(b for b in r["periods"] if b["signalDate"] == self.days[213])
        self.assertEqual("skipped", skipped["state"])
        self.assertIsNone(skipped["netReturn"])
        self.assertIn(self.codes[-1], skipped["reason"])
        self.assertEqual([], [t for t in r["trades"] if t["signalDate"] == self.days[213]])
        self.assertEqual(27, r["metrics"]["independentPeriods"])

    def test_blank_entry_open_and_exit_close_are_price_gaps_not_zero_returns(self):
        for day, field in [(214, "open"), (216, "close")]:
            with self.subTest(field=field):
                original = self.rows.copy()
                self.rows[field] = self.rows[field].astype(object)
                self.bar(day, self.codes[-1], **{field: ""})
                self.publish()
                result = self.report()
                self.assertEqual("completed", result["status"])
                self.assertEqual("skipped", result["periods"][0]["state"])
                self.assertIsNone(result["periods"][0]["benchmarkReturn"])
                self.assertIn(self.days[day], result["data"]["gaps"][0]["dates"])
                self.rows = original

    def test_almost_qualifying_signals_do_not_enter(self):
        for template in ["volume_breakout", "pullback_breakout", "reversal", "low_volatility"]:
            with self.subTest(template=template):
                code = self.codes[0]
                original = self.rows.copy()
                self.bar(213, code, close=105, high=106, volume=200)
                if template == "volume_breakout":
                    self.bar(210, code, high=110)  # Breaks earlier closes, not earlier highs.
                if template == "pullback_breakout":
                    self.bar(212, code, close=90, low=89)  # Pullback without contraction.
                if template == "reversal":
                    self.bar(208, code, close=120, high=121)  # Different lookback has a decline.
                if template == "low_volatility":
                    self.bar(209, code, close=140, high=141)
                    self.bar(213, code, close=115, high=116)
                self.publish()
                result = self.report(template=template)
                self.assertEqual([], [t for t in result["trades"] if t["signalDate"] == self.days[213]])
                self.rows = original

    def test_short_development_history_exclusion_is_named_and_pool_floor_blocks(self):
        code = self.codes[-1]
        self.rows = self.rows.loc[(self.rows.code != code) | (self.rows.date >= self.days[200])]
        self.publish()
        result = research.preflight(self.root, plan())
        self.assertEqual("blocked", result["status"])
        self.assertEqual(4, result["data"]["eligibleAssets"])
        self.assertEqual(code, result["data"]["excluded"][0]["code"])
        self.assertTrue(result["data"]["excluded"][0]["reason"])
        self.assertTrue(result["repairActions"])
        self.assertIsNone(self.report()["metrics"]["totalReturn"])

    def test_bad_inputs_fail_closed_and_do_not_fallback(self):
        code = self.codes[0]
        first = self.rows.copy()
        for damage in ["duplicate", "price", "code", "unit", "adjust", "pointer", "symlink"]:
            with self.subTest(damage=damage):
                self.rows = first.copy()
                self.meta.update(volume_unit="hands", adjust="qfq")
                self.snapshot.unlink(missing_ok=True)
                if damage == "duplicate":
                    self.rows = pd.concat([self.rows, self.rows.iloc[:1]], ignore_index=True)
                if damage == "price":
                    self.bar(214, code, low=-1)
                if damage == "code":
                    self.rows.loc[0, "security"] = "600001.XSHG"
                if damage == "unit":
                    self.meta["volume_unit"] = "shares"
                if damage == "adjust":
                    self.rows.loc[0, "adjust"] = "hfq"
                self.publish()
                if damage == "pointer":
                    self.snapshot.write_text("version https://git-lfs.github.com/spec/v1\noid sha256:bad\n")
                if damage == "symlink":
                    outside = self.root / "private.csv"
                    self.snapshot.rename(outside)
                    self.snapshot.symlink_to(outside)
                result = research.preflight(self.root, plan())
                self.assertEqual("blocked", result["status"])
                self.assertTrue(result["repairActions"])

    def test_declared_release_roster_blocks_substitution_by_another_valid_code(self):
        path = self.live / "status.json"
        state = json.loads(path.read_bytes())
        state["run_id"] = "new-refresh"
        state["last_success"]["run_id"] = "release"
        state["stock_details"] = [{"code": code, "name": code, "state": "ready"} for code in self.codes]
        path.write_text(json.dumps(state))
        self.rows.loc[self.rows.code == self.codes[0], ["code", "security"]] = ["600001", "600001.XSHG"]
        self.rows.to_csv(self.snapshot, index=False)
        self.assertEqual("blocked", research.preflight(self.root, plan())["status"])

    def test_hash_binds_input_and_shanghai_completed_day(self):
        p = research.preflight(self.root, plan())
        self.assertRegex(p["data"]["dataHash"], "^[0-9a-f]{64}$")
        self.assertEqual(0, p["data"]["ageTradingDays"])
        self.now_at(300, hour=9)
        self.assertEqual(self.days[299], research.preflight(self.root, plan())["data"]["expectedDate"])
        self.now_at(302)
        self.assertEqual(3, research.preflight(self.root, plan())["data"]["ageTradingDays"])
        self.bar(20, self.codes[0], volume=111)
        self.publish()
        changed = research.run_research(self.root, plan(), p["data"]["dataHash"])
        self.assertEqual("blocked", changed["status"])
        self.assertEqual("DATA_HASH_CHANGED", changed["error"]["code"])

    def test_cash_and_constant_excess_are_not_independent_signal_evidence(self):
        r = self.report(feeRate=0, slippage=0)
        self.assertEqual("more_evidence", r["verdict"]["code"])
        self.assertEqual(0, r["metrics"]["signalTrades"])
        self.assertEqual(0, r["metrics"]["totalReturn"])
        self.assertIsNone(r["metrics"]["winRate"])
        self.assertEqual([None, None], r["metrics"]["excessCI"])

    def test_decisions_require_time_evidence_fresh_data_and_bounded_drawdown(self):
        m = dict(independentPeriods=30, signalTrades=14, activeSignalPeriods=30,
                 excessCI=[.01,.02], totalReturn=.1, maxDrawdown=.03)
        def decide(age=0, **change):
            return research.verdict(m | change, age, skipped=0)["code"]
        self.assertEqual("paper_observation", decide())
        for change in [dict(age=1), dict(independentPeriods=29), dict(maxDrawdown=.101),
                       dict(totalReturn=0), dict(excessCI=[-.02, .01]), dict(signalTrades=0)]:
            self.assertEqual("more_evidence", decide(**change))
        self.assertEqual("reject", decide(independentPeriods=12, excessCI=[-.02,-.01]))
        self.assertEqual("more_evidence", decide(independentPeriods=11, excessCI=[-.02,-.01]))
        self.assertEqual("more_evidence", decide(activeSignalPeriods=1))
        self.assertEqual("more_evidence", decide(activeSignalPeriods=11, excessCI=[-.02,-.01]))

    def test_circular_block_bootstrap_preserves_temporal_dependence(self):
        differences = np.array([.035] * 20 + [-.025] * 10)
        periods = [dict(state="evaluated", signalDate=str(i), exitDate=str(i + 1),
                        fees=0., signalAssets=1, netReturn=d, benchmarkReturn=0., excessReturn=d)
                   for i, d in enumerate(differences)]
        m, _ = research.summarize(periods, [])
        self.assertLessEqual(m["excessCI"][0], 0)
        self.assertGreaterEqual(m["excessCI"][1], 0)

    def test_one_signal_batch_does_not_earn_observation_when_cash_beats_a_falling_benchmark(self):
        periods = [dict(state="evaluated", signalDate=str(i), exitDate=str(i + 1), signalAssets=int(i == 0),
                        fees=0., netReturn=.01 if i == 0 else 0., benchmarkReturn=-.03,
                        excessReturn=.04 if i == 0 else .03) for i in range(40)]
        m, _ = research.summarize(periods, [dict(netReturn=.01)])
        self.assertGreater(m["excessCI"][0], 0)
        self.assertEqual("more_evidence", research.verdict(m, age=0, skipped=0)["code"])
        self.assertEqual(1, m["activeSignalPeriods"])
        self.assertEqual(39, m["cashPeriods"])
        self.assertEqual(.975, m["averageCashWeight"])

    def test_plan_numeric_bounds_and_unsupported_fields_are_rejected(self):
        for changes in [dict(holdDays=True), dict(lookback=4), dict(maxPositions=2.5),
                        dict(feeRate=-.01), dict(volumeRatio=1e10), dict(slippage=float("nan")),
                        dict(templateId="eval"), dict(path="/etc/passwd")]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                research.preflight(self.root, plan() | changes)


if __name__ == "__main__":
    unittest.main()
