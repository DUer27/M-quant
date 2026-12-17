"""Bounded, overlapping pages from Tencent's forward-adjusted daily endpoint."""
import time
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from zoneinfo import ZoneInfo

URL = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get'
# A request for 2,000 rows can return only 640, even with an explicit start.
PAGE_SIZE = 600
MAX_PAGES = 16


def _use_latest_close(end):
    now = datetime.now(ZoneInfo('Asia/Shanghai'))
    return end == now.date().isoformat() and now.hour >= 15


def _matches(left, right):
    try:
        return left[0] == right[0] and all(Decimal(str(a)) == Decimal(str(b))
                                           for a, b in zip(left[1:6], right[1:6]))
    except InvalidOperation:
        return False


def tencent_daily_rows(session, symbol, start, end, timeout, headers):
    """Read newest first. One common trading day must agree before joining pages."""
    rows, until = [], end
    for page in range(MAX_PAGES):
        if page:
            wait = getattr(session, 'wait_for_daily_page', None)
            if wait:
                wait('tencent')
            else:
                time.sleep(.6)
        # Tencent may omit today's final bar when an explicit end is given.
        # Only today's first page can append the close beyond the historical row cap.
        latest = page == 0 and _use_latest_close(end)
        query_end = '' if latest else until
        response = session.get(URL, params={'param': f'{symbol},day,{start},{query_end},{PAGE_SIZE},qfq'},
                               headers=headers, timeout=(5, timeout))
        response.raise_for_status()
        payload = response.json()
        if not isinstance(payload, dict) or str(payload.get('code')) != '0' or not isinstance(payload.get('data'), dict):
            raise ValueError('腾讯日线响应结构无效')
        stock = payload['data'].get(symbol)
        if not isinstance(stock, dict):
            raise ValueError('腾讯日线缺少指定证券')
        part = stock.get('qfqday')
        if not isinstance(part, list) or (not part and stock.get('day')):
            raise ValueError('腾讯未返回明确的 qfqday 前复权日线')
        if len(part) > PAGE_SIZE + int(latest):
            raise ValueError('腾讯日线分页返回数量异常')
        previous = None
        for row in part:
            if not isinstance(row, list) or len(row) < 6 or not isinstance(row[0], str):
                raise ValueError('腾讯日线字段不完整')
            day = date.fromisoformat(row[0]).isoformat()
            if day != row[0] or not start <= day <= until or (previous and day <= previous):
                raise ValueError('腾讯日线日期超出请求范围、重复或倒序')
            previous = day
        if len(part) > PAGE_SIZE and previous != end:
            raise ValueError('腾讯日线超出分页上限且末条不属于目标日')
        if rows:
            if not part or not _matches(part[-1], rows[0]):
                raise ValueError('腾讯前复权日线分页衔接日缺失或价量不一致')
            rows = part[:-1] + rows
        else:
            rows = part
        if len(part) < PAGE_SIZE or part[0][0] == start:
            return rows
        until = part[0][0]
    raise ValueError('腾讯日线超过单次分页上限，未将截断结果写入历史')
