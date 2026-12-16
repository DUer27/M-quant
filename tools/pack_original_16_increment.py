"""从已核验的 14 条升级到原 16 条。只打包新增的两份资金流快照与两份清单。

check 不写入项目。pack 要求目标机器的实际 inventory，接收端仍用原
three_year_transfer.py verify/import，沿用逐文件复核、拒绝覆盖和失败回滚。
"""
import argparse
import hashlib
import json
import sys
import tempfile
from pathlib import Path

if __package__:
    from . import three_year_transfer as tx
else:
    import three_year_transfer as tx


FUNDS = tx.EXTRA[1:]
READY14 = set(tx.POOLS) - set(FUNDS)
BASE_AUDIT = "outputs/audits/ready14-20261214/combined-audit.json"
FLOW_AUDIT = "outputs/audits/finish16-20261214/flow-installed.json"


def evidence(path):
    """同一份只读内容同时用于校验和绑定，避免两次打开结果不一致。"""
    with path.open("rb") as source:
        content = source.read(2**22 + 1)
    tx.check(len(content) <= 2**22, "核验记录过大 " + str(path))
    return json.loads(content), dict(sha256=hashlib.sha256(content).hexdigest(), bytes=len(content))


def combine(source, old, flow):
    tx.check(len(old["pools"]) == len(READY14) and {r["strategyId"] for r in old["pools"]} == READY14,
             "首批 14 条核验名单不一致")
    tx.check(flow["phase"] == "installed" and flow["period"] == tx.PERIOD and flow["backtestExecuted"] is False,
             "资金流必须通过正式输入目录的三年只读核验")
    tx.check(len(flow["checks"]) == 2 and {r["strategyId"] for r in flow["checks"]} == set(FUNDS),
             "资金流两条核验名单不一致")
    for item in flow["checks"]:
        tx.check(item["fullCrossSections"] == 727 and item["signalDates"] == 146
                 and item["rows"] == 217848 and item["excluded"] == 252
                 and item["minRows"] >= 80 and item["backtestExecuted"] is False,
                 "资金流有效截面、信号或停牌覆盖不符合当前沪深300历史名单 " + item["strategyId"])
    audit = dict(annual=old["annual"], pools=old["pools"] + flow["checks"])
    tx.validate_audit(source, audit)
    return audit


def delta_for(source, target):
    tx.validate_source(source)
    tx.validate_source(target)
    tx.check(source["complete"] and source["ready"] == 16, "源端尚未完成原 16 条输入")
    tx.check(target.get("scope") == "file_integrity_only" and target.get("simulated") is not True
             and target["ready"] == 14 and target["missing"] == list(FUNDS)
             and set(target["pools"]) == READY14, "目标必须是只缺两条资金流的实际 14 条清单")
    delta = tx.plan(source, target)
    tx.check(delta["canTransfer"], "目标与首批输入存在指纹冲突 " + str(delta["conflicts"]))
    expected = sorted(name for strategy in FUNDS for name in tx.pool_paths(strategy, source["pools"][strategy]))
    tx.check(delta["transfer"] == expected and set(delta["reuse"]) == set(target["files"]),
             "增量范围不符，必须只新增两条资金流的四个文件")
    return delta


def prepare(root, *, target_file=None, bundle=None, base_audit=None, flow_audit=None):
    root = root.resolve(strict=True)
    source = tx.inventory(root)
    tx.validate_source(source)
    receipt = dict(scope="original-16-from-ready-14", ready=source["ready"], total=16, missing=source["missing"],
                   baseSha256=source["base"]["sha256"], backtestExecuted=False, bundleCreated=False,
                   sourceCheckedAt=source["checkedAt"], targetVerified=False)
    if not source["complete"]:
        tx.check(bundle is None, "源端不足 16 条，尚缺 " + ", ".join(source["missing"]))
        if set(source["pools"]) == READY14:
            old, old_ref = evidence(base_audit or tx.file_at(root, BASE_AUDIT))
            tx.validate_audit(source, old)
            receipt.update(baseAudit=old_ref, verifiedOriginal14=True)
        return dict(receipt, status="blocked", blocker="INPUT_COVERAGE")
    old, old_ref = evidence(base_audit or tx.file_at(root, BASE_AUDIT))
    flow, flow_ref = evidence(flow_audit or tx.file_at(root, FLOW_AUDIT))
    audit = combine(source, old, flow)
    receipt.update(baseAudit=old_ref, flowAudit=flow_ref, verifiedOriginal14=True)
    if target_file is None:
        tx.check(bundle is None, "必须提供目标机器清单")
        return dict(receipt, status="blocked", blocker="TARGET_INVENTORY_REQUIRED")
    target, target_ref = evidence(target_file)
    delta = delta_for(source, target)
    receipt.update(targetVerified=True, targetInventory=target_ref)
    if bundle is None:
        return {**receipt, **delta, "status": "ready"}
    # 复用旧版收件工具的数据格式。归一化审计记录内嵌 transfer.json，保留快照身份与年度审计绑定。
    with tempfile.TemporaryDirectory() as directory:
        proof = Path(directory) / "combined.json"
        proof.write_bytes(json.dumps(audit, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        result = tx._write_bundle(root, source, delta, bundle, proof)
    return {**receipt, **result, "status": "packed", "bundleCreated": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("check", "pack"):
        cmd = commands.add_parser(name)
        cmd.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
        cmd.add_argument("--target", type=Path, required=name == "pack")
        cmd.add_argument("--base-audit", type=Path)
        cmd.add_argument("--flow-audit", type=Path)
        if name == "pack":
            cmd.add_argument("--bundle", type=Path, required=True)
    args = parser.parse_args()
    result = prepare(args.root, target_file=args.target, bundle=getattr(args, "bundle", None),
                     base_audit=args.base_audit, flow_audit=args.flow_audit)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 2 if result["status"] == "blocked" else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        sys.exit("原 16 条增量检查失败，" + str(error))
