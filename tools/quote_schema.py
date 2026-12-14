"""Shared quote fields and normalization for the trial probe and the paper quote worker."""
import math
import re
from datetime import datetime
from zoneinfo import ZoneInfo

CHINA = ZoneInfo("Asia/Shanghai")


def number(value, positive=False):
    result = float(value)
    if not math.isfinite(result) or result < 0 or (positive and result == 0):
        raise ValueError("无效价格或数量")
    return result


def symbol(code):
    if not re.fullmatch(r"[036]\d{5}", code):
        raise ValueError("试验代码不受支持")
    return ("sh" if code.startswith("6") else "sz") + code


def quote_symbol(code):
    """Quote feeds have their own board coverage, separate from the minute trial."""
    if re.fullmatch(r"920[0-9]{3}", code):
        return "bj" + code
    return symbol(code)


QUOTE_PATTERNS = {
    "sina": re.compile(r'(?:var\s+)?hq_str_((?:sh|sz|bj)[0-9]{6})="([^"\r\n]*)";'),
    "tencent": re.compile(r'v_((?:sh|sz|bj)[0-9]{6})="([^"\r\n]*)";'),
}


def quote_records(provider, text):
    # Build one index per response. Conflicting duplicates invalidate just that symbol.
    if isinstance(text, dict):
        return text
    records = {}
    for match in QUOTE_PATTERNS[provider].finditer(text):
        key, value = match.groups()
        records[key] = value if key not in records or records[key] == value else ""
    return records


def stamp(value, fmt):
    return datetime.strptime(value, fmt).replace(tzinfo=CHINA).isoformat()


def validate_quote(row, now):
    source_at = datetime.fromisoformat(row["source_time"])
    age = (now - source_at).total_seconds()
    if age < -5:
        raise ValueError("行情时间超过本机时间，需检查源时间或时钟")
    prices = [number(row[key], True) for key in ("open", "last", "high", "low")]
    if prices[2] < max(prices) - 1e-8 or prices[3] > min(prices) + 1e-8:
        raise ValueError("行情高低价关系不一致")
    number(row["volume_shares"])
    number(row["amount_yuan"])
    if len(row["bids"]) != 5 or len(row["asks"]) != 5:
        raise ValueError("五档盘口不完整")
    for levels in (row["bids"], row["asks"]):
        for level in levels:
            number(level["price"]); number(level["shares"])
    bids, asks = row["bids"], row["asks"]
    if bids[0]["price"] and asks[0]["price"] and bids[0]["price"] > asks[0]["price"]:
        raise ValueError("买一高于卖一")
    row["age_seconds"] = round(age, 3)
    row["fresh"] = 0 <= age <= 90
    row["adjust"] = "none"
    row["security_status"] = "unknown"  # quote availability is not a trading eligibility check
    return row


def parse_sina(text, codes, now):
    result = []
    records = quote_records("sina", text)
    for code in codes:
        parts = records.get(quote_symbol(code), "").split(",")
        if len(parts) < 32:
            raise ValueError(code + "：新浪返回字段不足")
        row = {"code": code, "name": parts[0], "open": number(parts[1]), "previous_close": number(parts[2]),
               "last": number(parts[3]), "high": number(parts[4]), "low": number(parts[5]),
               "volume_shares": number(parts[8]), "amount_yuan": number(parts[9]),
               "source_time": stamp(parts[30] + " " + parts[31], "%Y-%m-%d %H:%M:%S"),
               "bids": [{"shares": number(parts[10 + i * 2]), "price": number(parts[11 + i * 2])} for i in range(5)],
               "asks": [{"shares": number(parts[20 + i * 2]), "price": number(parts[21 + i * 2])} for i in range(5)],
               "source": "sina.quote"}
        result.append(validate_quote(row, now))
    return result


def parse_tencent(text, codes, now):
    result = []
    records = quote_records("tencent", text)
    for code in codes:
        parts = records.get(quote_symbol(code), "").split("~")
        if len(parts) < 38 or parts[2] != code:
            raise ValueError(code + "：腾讯代码或字段不完整")
        # STAR reports cumulative volume in shares, but quotes depth in lots.
        volume_unit = 1 if code.startswith(("688", "689")) else 100
        row = {"code": code, "name": parts[1], "last": number(parts[3]), "previous_close": number(parts[4]),
               "open": number(parts[5]), "volume_shares": number(parts[6]) * volume_unit,
               "high": number(parts[33]), "low": number(parts[34]), "amount_yuan": number(parts[37]) * 10000,
               "source_time": stamp(parts[30], "%Y%m%d%H%M%S"),
               "bids": [{"price": number(parts[9 + i * 2]), "shares": number(parts[10 + i * 2]) * 100} for i in range(5)],
               "asks": [{"price": number(parts[19 + i * 2]), "shares": number(parts[20 + i * 2]) * 100} for i in range(5)],
               "source": "tencent.quote"}
        result.append(validate_quote(row, now))
    return result


def parse_quote_batch(parser, text, codes, now):
    rows, failures = [], []
    if parser is parse_sina or parser is parse_tencent:
        text = quote_records("sina" if parser is parse_sina else "tencent", text)
    for code in codes:
        try:
            rows.extend(parser(text, [code], now))
        except (ValueError, KeyError, IndexError) as error:
            failures.append({"code": code, "reason": str(error)[:200]})
    return {"data": rows, "validation_failures": failures}
