"""使用空白临时项目及合成指纹验证 14 → 16 增量，不接触实际输入。"""
import copy
import json
import unittest
import zipfile

if __package__:
    from . import pack_original_16_increment as upgrade
    from . import test_three_year_transfer as fixtures
else:
    import pack_original_16_increment as upgrade
    import test_three_year_transfer as fixtures

tx = upgrade.tx


class IncrementTests(unittest.TestCase):
    def setUp(self):
        base = fixtures.OfflineTransfer()
        self.addCleanup(base.doCleanups)
        base.setUp()
        self.f = base
        self.src, self.dst = base.src, base.dst
        self.bundle = base.zip.with_name("funds.zip")
        self.target = base.zip.with_name("target.json")
        base.add_pool(tx.EXTRA[0])
        fixtures.put(self.src, tx.AUDIT, base.audit)
        fixtures.put(self.src, upgrade.BASE_AUDIT, base.audit)
        base.install(base.pack())
        fixtures.put(self.target.parent, self.target.name, tx.inventory(self.dst))
        self.flow = dict(period=tx.PERIOD, phase="installed", checks=[], backtestExecuted=False)

    def funds(self):
        for sid in upgrade.FUNDS:
            entry = self.f.add_pool(sid)
            self.flow["checks"].append(dict(entry, fullCrossSections=727, signalDates=146, minRows=296,
                                            rows=217848, excluded=252, backtestExecuted=False,
                                            status="passed_readonly_input_audit", tradingDays=727))
        fixtures.put(self.src, upgrade.FLOW_AUDIT, self.flow)

    def pack(self):
        return upgrade.prepare(self.src, target_file=self.target, bundle=self.bundle)

    def test_four_files_readback_and_repeat(self):
        self.funds()
        receipt = upgrade.prepare(self.src, target_file=self.target)
        self.assertEqual(receipt["status"], "ready")
        self.assertFalse(self.bundle.exists())
        result = self.pack()
        expected = [n for r in self.flow["checks"] for n in tx.pool_paths(r["strategyId"], r["snapshotId"])]
        self.assertCountEqual(expected, result["transfer"])
        self.assertTrue(result["targetVerified"])
        self.assertTrue(result["bundleCreated"])
        with zipfile.ZipFile(self.bundle) as z:
            self.assertCountEqual(z.namelist(), ["transfer.json", *expected])
            self.assertEqual(len(json.loads(z.read("transfer.json"))["audit"]["pools"]), 14)
        def receive(install=False):
            return tx.receive(self.dst, self.bundle, result["sha256"], install=install)
        self.assertEqual(receive()["installed"], 0)
        self.assertEqual(tx.inventory(self.dst)["ready"], 14)
        self.assertEqual(receive(True)["installed"], 4)
        self.assertEqual(receive(True)["installed"], 0)
        self.assertEqual(tx.inventory(self.dst)["files"], tx.inventory(self.src)["files"])
        with self.assertRaisesRegex(ValueError, "拒绝覆盖"):
            self.pack()

    def test_missing_and_unverified_funds(self):
        check = upgrade.prepare(self.src)
        self.assertEqual(check["missing"], list(upgrade.FUNDS))
        self.assertEqual(check["blocker"], "INPUT_COVERAGE")
        self.assertTrue(check["verifiedOriginal14"])
        with self.assertRaisesRegex(ValueError, "不足 16"):
            self.pack()
        self.funds()
        self.assertEqual(upgrade.prepare(self.src)["blocker"], "TARGET_INVENTORY_REQUIRED")
        for patch in (dict(phase="staged"), dict(checks=self.flow["checks"][:1]),
                      dict(checks=self.flow["checks"][:1]*2)):
            fixtures.put(self.src, upgrade.FLOW_AUDIT, {**self.flow, **patch})
            with self.assertRaises(ValueError):
                self.pack()
        for patch in (dict(fullCrossSections=726), dict(signalDates=145), dict(rows=1),
                      dict(tradingDays=728), dict(snapshotId="f"*64), dict(status="blocked")):
            flow = copy.deepcopy(self.flow)
            flow["checks"][1].update(patch)
            fixtures.put(self.src, upgrade.FLOW_AUDIT, flow)
            with self.assertRaises(ValueError):
                self.pack()
        self.assertFalse(self.bundle.exists())

    def test_target_member_substitution_and_simulation_rejected(self):
        self.funds()
        target = tx.load(self.target)
        fixtures.put(self.target.parent, self.target.name, {**target, "simulated": True})
        with self.assertRaisesRegex(ValueError, "实际 14"):
            self.pack()
        source = tx.inventory(self.src)
        impostor = copy.deepcopy(target)
        old, new = tx.EXTRA[:2]
        for name in tx.pool_paths(old, impostor["pools"].pop(old)):
            del impostor["files"][name]
        impostor["pools"][new] = source["pools"][new]
        for name in tx.pool_paths(new, source["pools"][new]):
            impostor["files"][name] = source["files"][name]
        impostor.update(tx.coverage(impostor["pools"]))
        with self.assertRaisesRegex(ValueError, "实际 14"):
            upgrade.delta_for(source, impostor)
        self.assertFalse(self.bundle.exists())

    def test_no_line_ending_normalization_and_no_overwrite_on_import(self):
        self.funds()
        latest = self.dst / tx.LATEST
        raw = latest.read_bytes()
        latest.write_bytes(raw + b"\n")
        (self.src / tx.LATEST).write_bytes(raw + b"\r\n")
        fixtures.put(self.target.parent, self.target.name, tx.inventory(self.dst))
        with self.assertRaisesRegex(ValueError, "指纹冲突"):
            self.pack()
        latest.write_bytes(raw)
        (self.src / tx.LATEST).write_bytes(raw)
        old = (self.dst / tx.MAPPING).read_bytes()
        fixtures.put(self.dst, tx.MAPPING, old + b"\r\n")
        fixtures.put(self.target.parent, self.target.name, tx.inventory(self.dst))
        with self.assertRaisesRegex(ValueError, "指纹冲突"):
            self.pack()
        self.assertFalse(self.bundle.exists())
        fixtures.put(self.dst, tx.MAPPING, old)
        fixtures.put(self.target.parent, self.target.name, tx.inventory(self.dst))
        result = self.pack()
        path = next(p for p in result["transfer"] if p.endswith("latest.json"))
        fixtures.put(self.dst, path, b"later change")
        with self.assertRaisesRegex(ValueError, "拒绝覆盖冲突"):
            tx.receive(self.dst, self.bundle, result["sha256"], install=True)
        self.assertEqual((self.dst / path).read_bytes(), b"later change")
        self.assertFalse(any((self.dst / name).exists() for name in result["transfer"] if name != path))

    def test_base_audit_is_bound_to_every_existing_snapshot(self):
        self.funds()
        old = tx.load(self.src / upgrade.BASE_AUDIT)
        old["pools"][-1]["snapshotId"] = "a"*64
        fixtures.put(self.src, upgrade.BASE_AUDIT, old)
        with self.assertRaisesRegex(ValueError, "逐字段审计"):
            self.pack()
        self.assertFalse(self.bundle.exists())


if __name__ == "__main__":
    unittest.main()
