"""仅比较已抽取的合并表与通达信旧档，反查列错位、金额单位。后者不参与任何回填。"""
from collections import Counter
import gzip
import json
import sqlite3

from cache_cninfo_statement_pages import AUDIT, DATA, STORE, ROOT, atomic, sha256, read
from strategy_pool_history import symbol_aliases

COLUMNS={'total_assets':(39,'资产总计'), 'operating_revenue':(73,'其中：营业收入'),
         'operating_cost':(74,'其中：营业成本'), 'total_net_profit':(94,'五、净利润'),
         'parent_net_profit':(95,'归属于母公司所有者的净利润'),
         'net_cash_operate':(106,'经营活动产生的现金流量净额'),
         'parent_equity':(270,'归属于母公司股东权益(资产负债表)'),
         'total_revenue':(501,'营业总收入(万元)')}


def main():
    db=STORE/'candidate-indicators.sqlite'
    src=DATA/'tdx-financial-manifest.json'
    aliases=symbol_aliases()
    status=read(AUDIT/'financial-status.json')
    if status['sha256']!=sha256(db):
        raise ValueError('候选库指纹已变更')
    con=sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)
    conflicts=[]
    similar,other,unknown=Counter(),Counter(),Counter()
    for file in read(src)['files']:
        path=ROOT/file['decodedFile']
        if sha256(path)!=file['decodedSha256']:
            raise ValueError('对照档案指纹变更')
        with gzip.open(path,'rt',encoding='utf-8') as stream:
            data=json.load(stream)
        ref={aliases.get(r['code'],r['code']):r['values'] for r in data['rows']}
        if not all(data['fields'][col]==label for col,label in COLUMNS.values()):
            raise ValueError('通达信对照栏发生变动')
        date=data['reportDate']
        p=date[:4]+'Q'+str(int(date[4:6])//3)
        for code,raw in con.execute('SELECT code,sourceJson FROM quarter WHERE period=?',(p,)):
            row=json.loads(raw)
            values=ref.get(aliases.get(code,code))
            for field,(col,_) in COLUMNS.items():
                if field not in row:
                    continue
                a=row[field]
                if not values or values[col]==0:
                    unknown[field]+=1
                    continue
                b=values[col]*(10000 if col==501 else 1)
                # 四舍五入、公开档案浮点精度、报表百万元单位仅用于初筛。
                if abs(a-b)<=max(1000000,abs(b)*0.0001):
                    similar[field]+=1
                else:
                    other[field]+=1
                    conflicts.append(dict(code=code,period=p,field=field,original=a,
                        comparison=b,ratio=round(a/b,6),source=row['sources'][0]['announcementId']))
    invalid=con.execute('SELECT COUNT(*) FROM memberDay m JOIN quarter q USING(code,period) WHERE q.publishedDate>=m.date').fetchone()[0]
    lending=con.execute('SELECT COUNT(*) FROM memberDay WHERE period IS NULL').fetchone()[0]
    count=con.execute('SELECT COUNT(*) FROM memberDay').fetchone()[0]
    if invalid or count!=218100 or con.execute('PRAGMA integrity_check').fetchone()[0]!='ok':
        raise ValueError('时点、成员数量或完整性检查失败')
    con.close()
    audit=dict(candidatesSha256=status['sha256'],referenceManifestSha256=sha256(src),
        checked=sum(similar.values())+len(conflicts),withinTolerance=sum(similar.values()),
        byField=similar,discrepancies=other,unavailable=unknown,memberDaysWithoutReport=lending,
        noncausalMemberDays=invalid,usedForBackfill=False,
        note='仅筛查超过100万元及参考值万分之一的差异。供应商档案有后续修订，匹配不代表聚宽等价，差异也不直接证明原表有错。')
    atomic(AUDIT/'comparison-summary.json',audit)
    atomic(AUDIT/'comparison-review.json',conflicts)
    print(json.dumps(audit,ensure_ascii=False))


if __name__=='__main__':
    main()

