"""只用临时合成文件验证迁移，不依赖平台或现有策略数据。"""
import hashlib
import io
import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

if __package__:
    from . import three_year_transfer as t
else:
    import three_year_transfer as t


def put(root, name, data):
    path = root / name
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_bytes(data if isinstance(data, bytes) else json.dumps(data).encode())
    return t.fingerprint(path)["sha256"]


class OfflineTransfer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.src, self.dst, self.zip = [Path(tmp.name) / n for n in ("src", "dst", "delta.zip")]
        base = b"tiny annual fixture"
        sid = hashlib.sha256(base).hexdigest()
        latest, manifest, self.db = t.base_paths(sid)
        for root in [self.src, self.dst]:
            put(root, self.db, base)
            for name in latest, manifest:
                put(root, name, {"snapshotId": sid, "sha256": sid, "file": "data.sqlite"})
        put(self.src, t.MAPPING, b"verified fixture")
        for name, names in t.CATALOGS.items():
            put(self.src, t.DATA + name, {"memberships": [
                {"file": k, "sha256": put(self.src, t.DATA + k, {"fixture": k})} for k in names]})
        evidence = [{"file": k, **t.fingerprint(self.src / k)} for k in (
            t.MAPPING, t.DATA+"membership-manifest.json", t.DATA+"memberships/000300.json")]
        self.audit = {"annual": [
            {"strategyId": s, "universeId": u, "snapshotId": sid, "status": "passed_readonly_input_audit",
             "audit": {"tradingDays": 727}, "requestedRange": t.PERIOD, "universeBinding": {"sourceFiles": evidence}}
            for s, u in [(t.CORE, "all_a"), (t.KLINE, "all_a"), (t.KLINE, "csi300")]], "pools": []}
        for name, group in t.GROUPS.items():
            put(self.src, t.DATA + name, {"inputs": [self.add_pool(s) for s in group]})
        put(self.src, t.AUDIT, self.audit)
        self.server = t.inventory(self.dst)

    def add_pool(self, strategy):
        blob = ("tiny fixture " + strategy).encode()
        sid = hashlib.sha256(blob).hexdigest()
        latest, snap = t.pool_paths(strategy, sid)
        put(self.src, snap, blob)
        row = {"strategyId": strategy, "snapshotId": sid, "factorDates": 727, "period": t.PERIOD}
        put(self.src, latest, row)
        self.audit["pools"].append({**row, "status": "passed_readonly_input_audit", "tradingDays": 727})
        return row

    def pack(self):
        return t.pack(self.src, self.server, self.zip, allow_partial=True)["sha256"]

    def install(self, digest):
        return t.receive(self.dst, self.zip, digest, install=True, allow_partial=True)

    def test_preparation_then_final_increment(self):
        source = t.inventory(self.src)
        self.assertEqual(source["ready"], 13)
        self.assertEqual(source["missing"], list(t.EXTRA))
        self.assertFalse(t.plan(source)["canTransfer"])
        with self.assertRaisesRegex(ValueError, "16"):
            t.pack(self.src, self.server, self.zip)
        digest = self.pack()
        with zipfile.ZipFile(self.zip) as z:
            self.assertNotIn(self.db, z.namelist())
        with self.assertRaisesRegex(ValueError, "allow-partial"):
            t.receive(self.dst, self.zip, digest, install=True)
        t.receive(self.dst, self.zip, digest, allow_partial=True)
        self.assertEqual(self.server["files"], t.inventory(self.dst)["files"])
        self.assertEqual(self.install(digest)["installed"], 35)
        self.assertEqual(self.install(digest)["installed"], 0)
        for strategy in t.EXTRA:
            self.add_pool(strategy)
        put(self.src, t.AUDIT, self.audit)
        other = self.zip.with_name("final.zip")
        result = t.pack(self.src, t.inventory(self.dst), other)
        self.assertEqual(len(result["transfer"]), 6)
        self.assertTrue(t.receive(self.dst, other, result["sha256"], install=True)["complete"])
        self.assertEqual(t.inventory(self.src)["files"], t.inventory(self.dst)["files"])

    def test_offline_is_partial_only_and_real_base_is_required(self):
        result = t.prepare_offline(self.src, self.zip, allow_partial=False)
        self.assertEqual(result["mode"], "offline_preparation_13_of_16")
        self.assertFalse(result["targetVerified"])
        self.assertIsNone(result["baseMatched"])
        self.assertFalse(result["canTransfer"])
        self.assertEqual(len(result["transfer"]), 37)
        self.assertNotIn(self.db, result["transfer"])
        digest = result["sha256"]
        empty = self.zip.parent / "empty"
        empty.mkdir()
        with self.assertRaisesRegex(ValueError, "缺少预期复用"):
            t.receive(empty, self.zip, digest, install=True, allow_partial=True)
        self.assertEqual(list(empty.iterdir()), [])
        with self.assertRaisesRegex(ValueError, "allow-partial"):
            t.receive(self.dst, self.zip, digest, install=True)
        self.assertEqual(self.install(digest)["installed"], 35)
        self.assertEqual(self.install(digest)["installed"], 0)
        put(self.dst, self.db, b"wrong annual data")
        with self.assertRaisesRegex(ValueError, "拒绝覆盖"):
            self.install(digest)

    def test_offline_14_cli_and_increment_from_13(self):
        old = self.zip.with_name("old.zip")
        digest = t.prepare_offline(self.src, old)["sha256"]
        t.receive(self.dst, old, digest, install=True, allow_partial=True)
        before = t.inventory(self.dst)
        jq = self.add_pool(t.EXTRA[0])
        put(self.src, t.AUDIT, self.audit)

        def run_cli(action, root, *args):
            argv = ["three_year_transfer.py", action, "--root", str(root), "--bundle", str(self.zip), *args]
            with patch.object(t.sys, "argv", argv), patch.object(t.sys, "stdout", io.StringIO()) as output:
                t.main()
                return json.loads(output.getvalue())

        with self.assertRaisesRegex(ValueError, "allow-partial"):
            run_cli("prepare-offline", self.src, "--assume-same-base")
        self.assertFalse(self.zip.exists())
        result = run_cli("prepare-offline", self.src, "--assume-same-base", "--allow-partial")
        self.assertEqual(result["mode"], "offline_preparation_14_of_16")
        self.assertEqual(result["ready"], 14)
        self.assertEqual(result["missing"], list(t.EXTRA[1:]))
        self.assertFalse(result["complete"])
        self.assertFalse(result["targetVerified"])
        self.assertEqual(len(result["transfer"]), 39)
        self.assertNotIn(self.db, result["transfer"])
        with zipfile.ZipFile(self.zip) as archive:
            meta = json.loads(archive.read("transfer.json"))
            self.assertEqual(meta["mode"], result["mode"])
            self.assertEqual(meta["requiredBase"], before["base"])
            self.assertEqual(meta["audit"]["pools"][-1]["snapshotId"], jq["snapshotId"])
        digest = result["sha256"]
        for action in ("verify", "import"):
            with self.assertRaisesRegex(ValueError, "allow-partial"):
                run_cli(action, self.dst, "--sha256", digest)
        verified = run_cli("verify", self.dst, "--sha256", digest, "--allow-partial")
        self.assertEqual(verified["installed"], 0)
        self.assertCountEqual(verified["toAdd"], t.pool_paths(t.EXTRA[0], jq["snapshotId"]))
        self.assertEqual(t.inventory(self.dst)["files"], before["files"])
        installed = run_cli("import", self.dst, "--sha256", digest, "--allow-partial")
        self.assertEqual(installed["installed"], 2)
        self.assertEqual(self.install(digest)["installed"], 0)
        self.assertEqual(t.inventory(self.src)["files"], t.inventory(self.dst)["files"])

    def test_offline_rejects_wrong_14_and_larger_sets(self):
        for strategy in (t.EXTRA[1], t.EXTRA[0], t.EXTRA[2]):
            self.add_pool(strategy)
            put(self.src, t.AUDIT, self.audit)
            with self.assertRaisesRegex(ValueError, "14/16"):
                t.prepare_offline(self.src, self.zip)
            self.assertFalse(self.zip.exists())

    def test_offline_14_requires_current_jq_audit_and_matching_mode(self):
        self.add_pool(t.EXTRA[0])
        with self.assertRaisesRegex(ValueError, t.EXTRA[0]):
            t.prepare_offline(self.src, self.zip)
        put(self.src, t.AUDIT, self.audit)
        t.prepare_offline(self.src, self.zip)
        for mode in (t.OFFLINE, "unknown", None):
            changed = self.zip.with_name(str(mode) + ".zip")
            with zipfile.ZipFile(self.zip) as src, zipfile.ZipFile(changed, "x") as dst:
                meta = json.loads(src.read("transfer.json"))
                if mode is None:
                    del meta["mode"]
                else:
                    meta["mode"] = mode
                dst.writestr("transfer.json", json.dumps(meta))
                for name in meta["send"]:
                    dst.writestr(name, src.read(name))
            with self.assertRaisesRegex(ValueError, "离线预备包范围"):
                t.receive(self.dst, changed, t.fingerprint(changed)["sha256"], install=True, allow_partial=True)
        self.assertEqual(t.inventory(self.dst)["files"], self.server["files"])

    def test_offline_reuses_orphan_database_and_rejects_stale_proof(self):
        stale = self.src / t.AUDIT
        saved = t.load(stale)
        self.audit["pools"][0]["tradingDays"] = 726
        put(self.src, t.AUDIT, self.audit)
        with self.assertRaisesRegex(ValueError, "逐字段审计"):
            t.prepare_offline(self.src, self.zip)
        put(self.src, t.AUDIT, saved)
        receipt = t.prepare_offline(self.src, self.zip)
        bare = self.zip.parent / "bare"
        put(bare, self.db, (self.dst / self.db).read_bytes())
        result = t.receive(bare, self.zip, receipt["sha256"], install=True, allow_partial=True)
        self.assertEqual(result["installed"], 37)
        self.assertEqual(t.inventory(self.src)["files"], t.inventory(bare)["files"])

    def test_changed_base_and_existing_pointer_block(self):
        put(self.dst, self.db, b"different")
        delta = t.plan(t.inventory(self.src), t.inventory(self.dst))
        self.assertFalse(delta["baseMatched"])
        self.assertIn(self.db, delta["conflicts"])
        put(self.dst, self.db, b"tiny annual fixture")
        current = t.POOL + t.REGIME + "/latest.json"
        put(self.dst, current, {"snapshotId": "0"*64})
        delta = t.plan(t.inventory(self.src), t.inventory(self.dst))
        self.assertIn(current, delta["conflicts"])
        self.assertFalse(delta["canTransfer"])
        with self.assertRaisesRegex(ValueError, "冲突"):
            self.install(self.pack())
        self.assertFalse((self.dst / t.MAPPING).exists())

    def test_stale_audit_cannot_publish(self):
        self.audit["pools"][0]["snapshotId"] = "1"*64
        put(self.src, t.AUDIT, self.audit)
        with self.assertRaisesRegex(ValueError, "逐字段审计"):
            self.pack()
        self.assertFalse(self.zip.exists())

    def test_mapping_drift(self):
        put(self.src, t.MAPPING, b"modified")
        with self.assertRaisesRegex(ValueError, "映射"):
            self.pack()

    def test_bad_bundle_and_extra_paths(self):
        digest = self.pack()
        with self.assertRaisesRegex(ValueError, "SHA"):
            self.install("1"*64)
        with zipfile.ZipFile(self.zip, "a") as z:
            z.writestr("../outside", "ignored")
        with self.assertRaisesRegex(ValueError, "路径"):
            self.install(t.fingerprint(self.zip)["sha256"])
        self.assertNotEqual(digest, t.fingerprint(self.zip)["sha256"])
        self.assertFalse((self.dst.parent / "outside").exists())
        self.assertEqual(self.server["files"], t.inventory(self.dst)["files"])

    def test_wrong_payload_even_with_new_outer_digest(self):
        self.pack()
        changed = self.zip.with_name("modified.zip")
        with zipfile.ZipFile(self.zip) as old, zipfile.ZipFile(changed, "x") as new:
            for name in old.namelist():
                raw = old.read(name)
                new.writestr(name, raw[::-1] if name == t.MAPPING else raw)
        with self.assertRaisesRegex(ValueError, "校验失败"):
            t.receive(self.dst, changed, t.fingerprint(changed)["sha256"], install=True, allow_partial=True)
        self.assertEqual(self.server["files"], t.inventory(self.dst)["files"])

    def test_failure_rolls_back_only_this_import(self):
        digest = self.pack()
        original = os.link
        def fail_after_data(src, dst):
            if str(dst).endswith("latest.json"):
                raise OSError("模拟发布中断")
            original(src, dst)
        with patch.object(os, "link", fail_after_data), self.assertRaisesRegex(OSError, "中断"):
            self.install(digest)
        self.assertEqual(self.server["files"], t.inventory(self.dst)["files"])
        self.assertEqual(self.install(digest)["installed"], 35)

    def test_parent_symlink_is_rejected(self):
        digest = self.pack()
        parent = self.dst / "outputs/strategy-pool-data"
        try:
            parent.symlink_to(self.src, target_is_directory=True)
        except OSError:
            # 无创建软链接权限的 Windows 用户用目录联接属性模拟同一边界。
            original = Path.lstat
            def mock_junction(path):
                if path == parent:
                    return SimpleNamespace(st_mode=0o040755, st_file_attributes=0x400)
                return original(path)
            with patch.object(Path, "lstat", mock_junction), self.assertRaisesRegex(ValueError, "重解析点"):
                self.install(digest)
            return
        with self.assertRaisesRegex(ValueError, "链接"):
            self.install(digest)


if __name__ == "__main__":
    unittest.main()
