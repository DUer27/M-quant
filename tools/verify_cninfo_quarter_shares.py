"""按当时已经披露的报表确认有争议的季末股数。后续股本档案仅用于发现需复核的对象。"""
import re
from pathlib import Path

from cache_cninfo_statement_pages import DATA, ROOT, STORE, atomic, pdf, read, sha256


# 人工查到的报表页、支持股数或面值的来源页。所有值重新从原件读取。
REVIEW = [
    ('001289','2024Q1',12,'2023Q4',84,'注销后，公司已行股份数减至'),
    ('002074','2024Q3',8,'2023Q4',140,'每股面值人民币1元'),
    ('002422','2025Q1',12,'2024Q4',161,'每股面值1元'),
    ('300496','2023Q3',7,'2022Q4',99,'每股面值1元'),
    ('300803','2022Q2',50,'2022Q2',29,'增加至'),
]


def extract(row, page):
    path = ROOT / row['file']
    if sha256(path) != row['sha256']:
        raise ValueError('报表指纹改变')
    with pdf.PdfDocument(str(path)) as doc:
        p = doc[page - 1]
        t = p.get_textpage()
        try:
            text = t.get_text_range()
        finally:
            t.close()
            p.close()
    return text, {k: row[k] for k in ('file','period','publishedDate','announcementId','sha256')} | {'page':page}


def main():
    rows = {(s['code'],r['period']):r for s in read(DATA / 'cninfo-original-pdfs-manifest.json')['sources']
            for r in s['reports']}
    records = []
    for code, period, balance_page, reference, note_page, marker in REVIEW:
        table, origin = extract(rows[code,period],balance_page)
        cells = [line.strip() for line in table.splitlines() if line.strip().startswith('股本 ')]
        if len(cells) != 1 or not re.fullmatch(r'股本\s+[\d,]+\.00\s+[\d,]+\.00',cells[0]):
            raise ValueError('列序无法核实 ' + code)
        shares = int(cells[0].split()[1][:-3].replace(',',''))
        note, support = extract(rows[code,reference],note_page)
        compact = re.sub(r'\s+', '', note)
        check = marker if '面值' in marker else marker + f'{shares:,}股'
        if check not in compact or support['publishedDate'] > origin['publishedDate']:
            raise ValueError('不满足面值或披露日期条件 ' + code)
        position = compact.index(check)
        records.append(dict(code=code, period=period, published=origin['publishedDate'], shares=shares,
                            basis='par_1_cny' if '面值' in marker else 'explicit_shares',
                            report=dict(**origin,line=cells[0]),
                            reference=dict(**support,text=compact[max(position-65,0):position+65])))
    result=dict(schema='mquant-report-end-share-review.v1', scriptSha256=sha256(Path(__file__)),
                records=records, vendorEqualityVerified=False)
    atomic(STORE/'supplements/quarter-shares.json', result)
    print('原表和面值或明确股数交叉核对',len(records))


if __name__ == '__main__':
    main()
