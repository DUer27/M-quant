"""离线增量迁移 2023—2025 冻结输入。仅 import 子命令向项目发布文件。"""
import argparse
import contextlib
import datetime
import hashlib
import json
import os
import re
import stat
import sys
import tempfile
import zipfile
from pathlib import Path


PERIOD = {"start": "2023-01-01", "end": "2025-12-31"}
CORE, KLINE = "core_volume_price_trend_v1", "kline_assisted_confirmation"
LCR = tuple("csi500_low_crowding_reversal_index_enhancement_" + v for v in ("v0", "v1", "v2", "v2_1"))
DAILY = tuple("ak_" + name + "_combo" for name in (
    "volume_trend_quality", "defensive_quality", "mean_reversion_quality",
    "anti_crowding_reversal", "contraction_breakout", "trend_pullback_reversal"))
REGIME = "akshare_regime_switch_contraction_mean_reversion_v1"
EXTRA = ("jq_quality_profit_liquidity_v1", "capital_follow_v0", "money_flow_kline_confirmation_v0")
POOLS = LCR + DAILY + (REGIME,) + EXTRA
LONG = "outputs/long-backtest/"
DATA = "outputs/strategy-pool-data/"
POOL = "outputs/pool-backtest/inputs/"
LATEST = LONG + "latest-snapshot.json"
MAPPING = LONG + "pipeline/verified-symbol-mappings.csv"
AUDIT = "outputs/audits/three-year-executors-20261213/validation.json"
INDICES = ("000300", "000905")
CATALOGS = {"membership-manifest.json": ["memberships/" + i + ".json" for i in INDICES],
            "memberships-warmup-manifest.json": ["memberships-warmup/" + i + ".json" for i in INDICES],
            "benchmark-manifest.json": ["benchmarks/" + i + ".XSHG.json" for i in INDICES]}
GROUPS = {"lcr-inputs-manifest.json": LCR, "ohlcv-inputs-manifest.json": DAILY,
          "regime-input-manifest.json": (REGIME,)}
COMMON = {MAPPING} | {DATA + f for f in (*CATALOGS, *GROUPS)} | {
    DATA + f for names in CATALOGS.values() for f in names}
SCHEMA = "mquant-three-year-transfer.v1"
OFFLINE = "offline_preparation_13_of_16"
OFFLINE_14 = "offline_preparation_14_of_16"
OFFLINE_BY_MISSING = {EXTRA: OFFLINE, EXTRA[1:]: OFFLINE_14}


def check(condition, message):
    if not condition:
        raise ValueError(message)


def sha(value):
    check(isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value), "无效 SHA-256")
    return value


def file_at(root, name):
    """仅接受程序从固定白名单构造的路径，拒绝软链接和 Windows 目录联接。"""
    path = root
    for part in name.split("/"):
        check(re.fullmatch("[a-zA-Z0-9_.-]+", part) and part not in (".", ".."), "无效路径")
        path = path / part
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        check(not stat.S_ISLNK(info.st_mode) and not getattr(info, "st_file_attributes", 0) & 0x400,
              "拒绝链接或重解析点 " + str(path))
    check(not path.exists() or path.is_file(), "目标不是普通文件 " + name)
    return path


def stream(source, dest=None):
    digest, size = hashlib.sha256(), 0
    while block := source.read(2**20):
        digest.update(block)
        size += len(block)
        if dest is not None:
            dest.write(block)
    return {"sha256": digest.hexdigest(), "bytes": size}


def fingerprint(path):
    with path.open("rb") as f:
        return stream(f)


def load(path):
    check(path.stat().st_size <= 2**22, "清单过大 " + str(path))
    return json.loads(path.read_bytes())


def base_paths(sid):
    folder = LONG + "snapshots/" + sha(sid) + "/"
    return (LATEST, folder + "manifest.json", folder + "data.sqlite")


def pool_paths(strategy, sid):
    check(strategy in POOLS, "未登记的策略")
    folder = POOL + strategy + "/"
    return (folder + "latest.json", folder + sha(sid) + ".json")


def coverage(pools, annual=True):
    missing = ([] if annual else [CORE, KLINE]) + [s for s in POOLS if s not in pools]
    return dict(ready=16-len(missing), total=16, missing=missing, complete=not missing)


def inventory(root):
    root = root.resolve(strict=True)
    files, pools, errors = {}, {}, []

    def inspect(name):
        path = file_at(root, name)
        if path.exists():
            files[name] = fingerprint(path)
            return files[name]
        return {}

    def read(name):
        if not inspect(name):
            return {}
        check(files[name]["bytes"] <= 2**22, "清单过大 " + name)
        raw = file_at(root, name).read_bytes()
        check(hashlib.sha256(raw).hexdigest() == files[name]["sha256"],
              "清单发生变化或过大 " + name)
        return json.loads(raw)

    base = None
    if latest := read(LATEST):
        sid = sha(latest["snapshotId"])
        _, manifest, db = base_paths(sid)
        actual = inspect(db)
        paired = read(manifest)
        if latest.get("file") != "data.sqlite" or latest.get("sha256") != sid or actual.get("sha256") != sid:
            errors.append("年度底库或清单不匹配 " + db)
        else:
            base = {"snapshotId": sid, "file": db, **actual}
        if paired and paired != latest:
            errors.append("年度快照内外清单冲突")
    for strategy in POOLS:
        name = POOL + strategy + "/latest.json"
        if not (item := read(name)):
            continue
        sid = sha(item["snapshotId"])
        snapshot = pool_paths(strategy, sid)[1]
        if (inspect(snapshot).get("sha256") != sid or item.get("strategyId") != strategy
                or item.get("period") != PERIOD or item.get("factorDates") != 727):
            errors.append("快照散列、身份或三年区间不符 " + name)
        else:
            pools[strategy] = sid
    for name in sorted(COMMON):
        inspect(name)
    for name, children in CATALOGS.items():
        if DATA + name not in files:
            continue
        doc = load(file_at(root, DATA + name))
        rows = doc.get("memberships", doc.get("benchmarks", []))
        if len(rows) != len(children) or {r["file"]: r["sha256"] for r in rows} != {
                f: files.get(DATA + f, {}).get("sha256") for f in children}:
            errors.append("成分或基准与清单不符 " + name)
    for name, group in GROUPS.items():
        if DATA + name not in files:
            continue
        doc = load(file_at(root, DATA + name))
        rows = doc.get("inputs", [doc])
        if len(rows) != len(group) or {r["strategyId"]: r["snapshotId"] for r in rows} != {
                s: pools.get(s) for s in group}:
            errors.append("冻结输入与分组清单不符 " + name)
    missing_shared = sorted(COMMON.difference(files))
    if base and base_paths(base["snapshotId"])[1] not in files:
        missing_shared.append(base_paths(base["snapshotId"])[1])
    status = coverage(pools, bool(base))
    status["complete"] = status["complete"] and not errors and not missing_shared
    return dict(schema=SCHEMA, checkedAt=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                period=PERIOD, base=base, pools=pools, files=files, errors=errors,
                missingShared=missing_shared, **status,
                backtestExecuted=False, scope="file_integrity_only")


def validate_source(source):
    check(source["schema"] == SCHEMA and source["period"] == PERIOD and source.get("base"),
          "缺少已核验的年度底库")
    check(not source["errors"] and not source["missingShared"],
          f'源端数据不完整 {source["errors"]} {source["missingShared"]}')
    base, pools, files = source["base"], source["pools"], source["files"]
    annual = base_paths(base["snapshotId"])
    check(base["file"] == annual[-1] and files[annual[-1]]["sha256"] == base["snapshotId"] == base["sha256"],
          "年度底库身份不一致")
    expected = set(annual) | COMMON
    for strategy, sid in pools.items():
        latest, blob = pool_paths(strategy, sid)
        expected.update((latest, blob))
        check(files[blob]["sha256"] == sid, "冻结输入散列不符 " + strategy)
    check(set(files) == expected and all(source[k] == v for k, v in coverage(pools).items()),
          "文件清单或策略计数不符")
    for info in files.values():
        check(sha(info["sha256"]) and 0 < info["bytes"] <= 2**34, "无效文件大小")


def validate_audit(source, audit):
    """执行器逐字段只读审计是准入凭据，缺失或过期时不能仅凭文件名打包。"""
    passed = "passed_readonly_input_audit"
    proof = {"annual": [], "pools": []}
    for strategy, universe in [(CORE, "all_a"), (KLINE, "all_a"), (KLINE, "csi300")]:
        row, = [r for r in audit["annual"] if (r["strategyId"], r["universeId"]) == (strategy, universe)]
        check(row["status"] == passed and row["snapshotId"] == source["base"]["snapshotId"]
              and row["audit"]["tradingDays"] == 727 and all(row["requestedRange"][k] == v for k, v in PERIOD.items()),
              "年度审计未通过或已过期 " + strategy)
        if universe == "csi300":
            evidence = {f["file"]: f["sha256"] for f in row["universeBinding"]["sourceFiles"]}
            check(evidence == {k: source["files"][k]["sha256"] for k in (
                DATA + "membership-manifest.json", DATA + "memberships/000300.json", MAPPING)},
                "K线成分或证券映射审计已过期")
        proof["annual"].append(dict(strategyId=strategy, universeId=universe, snapshotId=row["snapshotId"],
                                    status=passed, requestedRange=PERIOD, audit={"tradingDays": 727},
                                    universeBinding={"sourceFiles": [
                                        {"file": k, "sha256": v} for k, v in evidence.items()
                                    ]} if universe == "csi300" else None))
    for strategy, sid in source["pools"].items():
        rows = [r for r in audit["pools"] if r["strategyId"] == strategy]
        check(len(rows) == 1 and rows[0]["status"] == passed and rows[0].get("snapshotId") == sid
              and rows[0].get("tradingDays") == 727, "未通过对应快照的三年逐字段审计 " + strategy)
        proof["pools"].append(dict(strategyId=strategy, snapshotId=sid, status=passed, tradingDays=727))
    return proof


def plan(source, target=None):
    validate_source(source)
    simulate = target is None
    if simulate:
        target = dict(schema=SCHEMA, base=source["base"], files={
            k: source["files"][k] for k in base_paths(source["base"]["snapshotId"])})
    check(target["schema"] == SCHEMA, "目标清单版本不符")
    send, reuse, conflicts = [], [], []
    for name, expected in source["files"].items():
        actual = target["files"].get(name)
        if actual == expected:
            reuse.append(name)
        elif actual is None and name != source["base"]["file"]:
            send.append(name)
        else:
            conflicts.append(name)
    match = source["base"] == target.get("base") and source["base"]["file"] in reuse
    return dict(simulated=simulate, baseMatched=match, conflicts=sorted(conflicts),
                canTransfer=match and not conflicts and not simulate, transfer=sorted(send), reuse=sorted(reuse),
                transferBytes=sum(source["files"][f]["bytes"] for f in send),
                reusedBytes=sum(source["files"][f]["bytes"] for f in reuse), **coverage(source["pools"]))


def pack(root, target, bundle, allow_partial=False, audit_file=None):
    root = root.resolve(strict=True)
    source = inventory(root)
    delta = plan(source, target)
    check(delta["canTransfer"], "目标底库不符或存在冲突 " + str(delta["conflicts"]))
    check(source["complete"] or allow_partial, "仅完整16条可正式打包，预备包需 --allow-partial")
    return _write_bundle(root, source, delta, bundle, audit_file)


def offline_plan(source):
    """不虚构目标清单。仅排除已有的年度底库，两份底库清单仍随包附带。"""
    validate_source(source)
    mode = OFFLINE_BY_MISSING.get(tuple(source["missing"]))
    check(mode is not None, "离线预备仅限指定的 13/16 或 14/16 条")
    send = sorted(source["files"].keys() - {source["base"]["file"]})
    return dict(mode=mode, targetVerified=False, canTransfer=False, baseMatched=None,
                requiredBase=source["base"], transfer=send,
                transferBytes=sum(source["files"][k]["bytes"] for k in send), **coverage(source["pools"]))


def prepare_offline(root, bundle, audit_file=None, *, allow_partial=True):
    root = root.resolve(strict=True)
    source = inventory(root)
    delta = offline_plan(source)
    # 旧 13 条命令仅使用 --assume-same-base，保留其调用方式。
    check(delta["mode"] == OFFLINE or allow_partial, "14 条预备包需显式 --allow-partial")
    return _write_bundle(root, source, delta, bundle, audit_file)


def _write_bundle(root, source, delta, bundle, audit_file):
    proof_path = audit_file or file_at(root, AUDIT)
    audit = validate_audit(source, load(proof_path))
    meta = dict(source=source, audit=audit, send=delta["transfer"], auditSha256=fingerprint(proof_path)["sha256"])
    if "mode" in delta:
        meta.update(mode=delta["mode"], targetVerified=False, requiredBase=source["base"])
    check(not bundle.exists(), "拒绝覆盖已有包")
    with tempfile.TemporaryDirectory(dir=bundle.parent) as tmp:
        output = Path(tmp) / "bundle.zip"
        with zipfile.ZipFile(output, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
            archive.writestr("transfer.json", json.dumps(meta))
            for name in delta["transfer"]:
                with file_at(root, name).open("rb") as src, archive.open(name, "w", force_zip64=True) as dst:
                    check(stream(src, dst) == source["files"][name], "打包时源文件发生变化 " + name)
        receipt = fingerprint(output)
        os.link(output, bundle)
    return {**receipt, **delta}


def publish(root, staged):
    """只新增；数据先于清单，单个文件原子可见。失败只撤销本次创建的硬链接。"""
    linked = []
    try:
        for name in sorted(staged, key=lambda n: (n.endswith("/latest.json"), n == LATEST, "manifest.json" in n, n)):
            dest = file_at(root, name)
            dest.parent.mkdir(exist_ok=True, parents=True)
            os.link(staged[name], dest)
            linked.append((dest, staged[name]))
    except BaseException:
        for dest, temp in reversed(linked):
            if dest.exists() and dest.samefile(temp):
                dest.unlink()
        raise


def receive(root, bundle, expected_hash, *, install=False, allow_partial=False):
    root = root.resolve(strict=True)
    with bundle.open("rb") as handle, contextlib.ExitStack() as stack:
        check(stream(handle)["sha256"] == sha(expected_hash), "增量包 SHA-256 不符")
        archive = stack.enter_context(zipfile.ZipFile(handle))
        names = archive.namelist()
        check(len(names) == len(set(names)) and archive.getinfo("transfer.json").file_size <= 2**22,
              "重复文件或清单过大")
        meta = json.loads(archive.read("transfer.json"))
        source, send = meta["source"], meta["send"]
        validate_source(source)
        validate_audit(source, meta["audit"])
        if {"mode", "targetVerified", "requiredBase"}.intersection(meta):
            expected_plan = offline_plan(source)
            check(meta.get("mode") == expected_plan["mode"] and send == expected_plan["transfer"]
                  and meta.get("requiredBase") == source["base"] and meta.get("targetVerified") is False,
                  "离线预备包范围或底库约定不匹配")
        check(source["complete"] or allow_partial, "预备包需显式 --allow-partial")
        check(len(set(send)) == len(send) and set(names) == {"transfer.json", *send}
              and set(send) <= source["files"].keys() - {source["base"]["file"]}, "增量包路径不符")
        staged, missing = {}, []
        if install:
            temp = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=root)))
        for name, expected in source["files"].items():
            path = file_at(root, name)
            if path.exists():
                check(fingerprint(path) == expected, "拒绝覆盖冲突文件 " + name)
            else:
                check(name in send, "目标缺少预期复用的文件 " + name)
                missing.append(name)
            if name in send:
                check(archive.getinfo(name).file_size == expected["bytes"], "文件大小不符 " + name)
                with archive.open(name) as src, contextlib.ExitStack() as entry:
                    dst = None
                    if install and name in missing:
                        staged[name] = temp / str(len(staged))
                        dst = entry.enter_context(staged[name].open("xb"))
                    check(stream(src, dst) == expected, "包内文件校验失败 " + name)
        if install:
            publish(root, staged)
        return dict(verified=True, installed=len(staged), toAdd=missing, **coverage(source["pools"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    for name in ("inventory", "plan", "pack", "prepare-offline", "verify", "import"):
        cmd = sub.add_parser(name)
        if name != "plan":
            cmd.add_argument("--root", type=Path, default=Path.cwd())
        if name in ("inventory", "plan"):
            cmd.add_argument("--out", type=Path)
        else:
            cmd.add_argument("--bundle", type=Path, required=True)
            cmd.add_argument("--allow-partial", action="store_true")
        if name == "plan":
            cmd.add_argument("--source", type=Path, required=True)
            target = cmd.add_mutually_exclusive_group(required=True)
            target.add_argument("--target", type=Path)
            target.add_argument("--simulate-base-only", action="store_true")
        elif name == "pack":
            cmd.add_argument("--target", type=Path, required=True)
            cmd.add_argument("--audit", type=Path)
        elif name == "prepare-offline":
            cmd.add_argument("--assume-same-base", action="store_true", required=True,
                             help="仅生成指定的13或14条离线预备输入，核验和导入仍须检查目标底库")
            cmd.add_argument("--audit", type=Path)
        elif name in ("verify", "import"):
            cmd.add_argument("--sha256", required=True)
    args = parser.parse_args()
    if args.action == "inventory":
        result = inventory(args.root)
    elif args.action == "plan":
        result = plan(load(args.source), load(args.target) if args.target else None)
    elif args.action == "pack":
        result = pack(args.root, load(args.target), args.bundle, args.allow_partial, args.audit)
    elif args.action == "prepare-offline":
        result = prepare_offline(args.root, args.bundle, args.audit, allow_partial=args.allow_partial)
    else:
        result = receive(args.root, args.bundle, args.sha256, install=args.action == "import",
                         allow_partial=args.allow_partial)
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if getattr(args, "out", None):
        with args.out.open("x", encoding="utf-8") as f:
            f.write(text + "\n")
    print(text)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, TypeError, AttributeError, zipfile.BadZipFile) as exc:
        sys.exit("迁移检查失败，" + str(exc))
