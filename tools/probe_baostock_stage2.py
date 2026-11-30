"""Baostock只读小样本探测，独立进程限制网络超时。"""
from __future__ import annotations

import argparse
import json
import socket
from datetime import date, datetime, timedelta, timezone
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--as-of", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    output = Path(args.output)
    socket.setdefaulttimeout(7)
    import baostock as bs

    report = {"provider": "baostock", "clientVersion": getattr(bs, "__version__", "unknown"),
              "testedAt": datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds"),
              "status": "not_tested", "probes": [],
              "boundary": "仅匿名只读样本；不保存凭证，不将接口声明当作实测结果"}

    def save():
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    def query(name, capability, method, parameters):
        record = {"id": name, "capability": capability, "parameters": parameters}
        try:
            result = method(**parameters)
            rows = []
            while result.error_code == "0" and result.next():
                rows.append(dict(zip(result.fields, result.get_row_data())))
            record.update(status="verified_sample" if rows and result.error_code == "0" else "empty" if result.error_code == "0" else "invalid_response",
                          errorCode=result.error_code, message=result.error_msg, fields=result.fields, rowCount=len(rows), rows=rows)
            requested = parameters.get("date")
            if requested and rows and "updateDate" in rows[0]:
                observed = sorted(set(r["updateDate"] for r in rows))
                record["observedDates"] = observed
                if observed != [requested]:
                    record.update(status="partial", boundary="成分返回日期与请求日不同，需核实快照生效语义，不自动认定时点成分可用")
        except Exception as error:
            record.update(status="network_error", errorType=type(error).__name__)
        report["probes"].append(record)
        save()

    try:
        login = bs.login()
        if login.error_code != "0":
            report.update(status="network_error", errorCode=login.error_code, reason="匿名客户端未成功连接；不推断数据覆盖")
            save()
            return
        fields = "date,code,open,high,low,close,preclose,volume,amount,adjustflag,turn,tradestatus,pctChg,isST"
        end = (date.fromisoformat(args.as_of) - timedelta(days=1)).isoformat()
        start = (date.fromisoformat(args.as_of) - timedelta(days=18)).isoformat()
        query("old_stock", "historical_daily", bs.query_history_k_data_plus, {"code": "sh.600000", "fields": fields, "start_date": "2009-01-01", "end_date": "2009-01-20", "frequency": "d", "adjustflag": "3"})
        query("recent_stock", "recent_daily", bs.query_history_k_data_plus, {"code": "sh.600000", "fields": fields, "start_date": start, "end_date": end, "frequency": "d", "adjustflag": "3"})
        query("old_membership", "historical_constituents", bs.query_hs300_stocks, {"date": "2009-01-05"})
        query("middle_membership", "historical_constituents", bs.query_hs300_stocks, {"date": "2024-01-02"})
        query("recent_membership", "historical_constituents", bs.query_hs300_stocks, {"date": end})
        query("suspended_stock", "trading_status", bs.query_history_k_data_plus, {"code": "sz.000002", "fields": fields, "start_date": "2015-12-21", "end_date": "2015-12-31", "frequency": "d", "adjustflag": "3"})
        query("delisted_master", "delisted_history", bs.query_stock_basic, {"code": "sh.600001"})
        query("delisted_old", "delisted_history", bs.query_history_k_data_plus, {"code": "sh.600001", "fields": fields, "start_date": "2009-01-01", "end_date": "2009-01-20", "frequency": "d", "adjustflag": "3"})
        query("adjustments", "corporate_actions", bs.query_adjust_factor, {"code": "sh.600000", "start_date": "2023-01-01", "end_date": "2023-12-31"})
        query("dividends", "corporate_actions", bs.query_dividend_data, {"code": "sh.600000", "year": "2023", "yearType": "operate"})
        query("calendar_old", "calendar", bs.query_trade_dates, {"start_date": "2009-01-01", "end_date": "2009-01-20"})
        query("calendar_recent", "calendar", bs.query_trade_dates, {"start_date": start, "end_date": end})
        report["status"] = "verified_sample" if any(p["status"] == "verified_sample" for p in report["probes"]) else "partial"
    except Exception as error:
        report.update(status="network_error", errorType=type(error).__name__, reason="匿名客户端连接失败")
    finally:
        save()
        try:
            bs.logout()
        except Exception:
            pass


if __name__ == "__main__":
    main()
