"""发行人公告正文核验：生效日、前后简称和风险类型，无法证明则保留待核。"""
from datetime import date,datetime,timezone,timedelta
from hashlib import sha256
from pathlib import Path
from collections import Counter
import argparse,json,re,unicodedata
from annual_alternate_sources import BASE,atomic
from annual_status_events import st_flag,normalized_name

DATE=r'(20\d{2})年(\d{1,2})月(\d{1,2})日'
QUOTE=r'[“"‘「]';CLOSE=r'[”"’」]'

def compact(value):return re.sub(r'\s+','',unicodedata.normalize('NFKC',value)).translate(str.maketrans({'∗':'*','⋆':'*','﹡':'*'}))

def valid_name(value):
    n=normalized_name(value).strip('“”"‘’「」:：')
    return n if re.fullmatch(r'[A-Z0-9*\-·\u4e00-\u9fff]{1,18}',n) else None

def header_name(text):
    head=text[:1200]
    m=re.search(r'(?:证券|股票)简称[：:]\s*([^\n\r:：]{1,45})',head)
    if not m:return None
    value=re.split(r'公告编号|股票代码|证券代码|债券代码|债券简称|公告编码|编号|[，,;；|/]',m[1])[0]
    value=re.split(r'\s{3,}',value.strip())[0]
    return valid_name(value)

def parse_text(text,code,published,title,kind):
    text=unicodedata.normalize('NFKC',text);c=compact(text);before=header_name(text);after=None;proof=[];issues=[]
    if code not in c[:1000]:issues.append('pdf_security_code_not_in_header')
    pairs=[]
    pattern=r'(?:股票|证券|A股)?(?:的)?简称[：:]?(?:将|拟)?(?:由|从)?'+QUOTE+r'([^”"’」]{1,20})'+CLOSE+r'[^。;；]{0,15}?(?:变更为|更改为|改为|变为|变更成)'+QUOTE+r'([^”"’」]{1,20})'+CLOSE
    for m in re.finditer(pattern,c):
        if any(word in c[max(0,m.start()-5):m.start()] for word in ('扩位','存托','H股','B股')):continue
        left,right=valid_name(m[1]),valid_name(m[2])
        if left and right:pairs.append((m.start(),left,right,m[0]))
    if pairs:
        consistent=[p for p in pairs if p[1]==before] or pairs
        chosen=consistent[0];before,after=chosen[1:3];proof.append({'field':'names','text':chosen[3],'position':chosen[0]})
        same_section=[p for p in consistent if p[0]<min(2000,chosen[0]+250)]
        if len({st_flag(p[2]) for p in same_section})>1:issues.append('multiple_current_name_pairs')
    if after is None:
        patterns=[r'(?:实施|撤销)[^。;；]{0,45}?后(?:公司)?(?:A股|股票|证券)?简称(?:将)?(?:为|变为|变更为)[：:]?'+QUOTE+r'([^”"’」]{1,20})'+CLOSE,
                  r'(?:股票|证券)简称(?:将)?(?:变更为|更改为|变为)[：:]?'+QUOTE+r'([^”"’」]{1,20})'+CLOSE]
        for pattern in patterns:
            m=re.search(pattern,c[:4000])
            if m and valid_name(m[1]):after=valid_name(m[1]);proof.append({'field':'afterName','text':m[0],'position':m.start()});break
    if after is None:
        m=re.search(r'变更后的(?:公司)?(?:股票)?(?:证券)?简称[：:]\s*([^\n\r,，;；:：]{1,20})',text)
        if m and valid_name(m[1]):after=valid_name(m[1]);proof.append({'field':'afterName','text':m[0]})
    if after is None:
        m=re.search(r'(?:实施|撤销)(?:退市风险警示|其他风险警示|风险警示)?后(?:公司|A股|股票|证券)*简称(?:仍)?为[：:]?'+QUOTE+r'?([A-Z*\u4e00-\u9fff]{1,12})(?=[”"，,。;；])',c[:2500])
        if m and valid_name(m[1]):after=valid_name(m[1]);proof.append({'field':'afterName','text':m[0]})
    parsed=[];pub=date.fromisoformat(published)
    for m in re.finditer(DATE,c):
        try:effective=date(int(m[1]),int(m[2]),int(m[3]))
        except ValueError:continue
        if not pub-timedelta(days=5)<=effective<=pub+timedelta(days=20):continue
        prior=c[max(0,m.start()-90):m.start()];rest=c[m.end():m.end()+160]
        next_date=re.search(DATE,rest)
        if next_date:rest=rest[:next_date.start()]
        following=re.split(r'[。;；]',rest,maxsplit=1)[0]
        score=0
        if re.search(r'(?:起始日|生效日|变更日期|变更日|启用日期)(?:期)?[为:：]*$',prior) and re.search(r'风险警示|简称|退市整理',prior):score=10
        elif re.search(r'(?:自|将于|于)$',prior) and ('复牌' in following or re.search(r'(?:起|开市起).{0,12}(?:实施|撤销|变更)',following)) and ('风险警示' in following or '简称' in following):score=8
        elif re.search(r'(?:自|将于|于)$',prior) and '复牌' in following and ('风险警示' in c[:1800] or '简称' in title):score=7
        if score:parsed.append((score,effective.isoformat(),prior[-55:]+m[0]+following[:110],m.start()))
    effective=None
    if parsed:
        maximum=max(p[0] for p in parsed);best=[p for p in parsed if p[0]==maximum]
        if len({p[1] for p in best})==1:effective=best[0][1];proof.append({'field':'effectiveDate','text':best[0][2],'position':best[0][3]})
        else:issues.append('multiple_effective_dates')
    old_flag=st_flag(before);new_flag=st_flag(after)
    status='needs_review';event_type='unresolved';phase=None
    unchanged=bool(re.search(r'(?:股票|证券)(?:的)?简称(?:仍为[^。]{0,30}|[^。]{0,8})(?:保持不变|不变|未发生变化)',c[:4500]))
    if before and after and effective and old_flag is not None and new_flag is not None:
        status='verified_transition';event_type='implementation' if old_flag=='0' and new_flag=='1' else 'withdrawal' if old_flag=='1' and new_flag=='0' else 'risk_type_or_name_change'
    elif kind=='risk_state_candidate' and old_flag=='1' and ('继续' in title or '叠加' in title) and new_flag in (None,'1'):
        new_flag='1';status='verified_continuation';event_type='continued_risk_warning'
    elif unchanged and old_flag is not None:
        new_flag=old_flag;status='verified_continuation';event_type='name_unchanged'
    elif kind=='delisting_phase_candidate':
        phase='delisting_phase_requires_effective_date';event_type='trading_phase_change'
        m=re.search(r'(?:证券|股票)简称[：:]\s*((?:退市[^\n\r:：]{1,16})|(?:[^\n\r:：]{1,12}退))',text)
        phase_name=valid_name(re.split(r'[，,。.;；、|]',m[1])[0]) if m else None
        if phase_name and effective and ('进入退市整理期' in c or '退市整理期的交易起始日' in c):
            after=phase_name;new_flag='0';phase='delisting_consolidation';status='verified_transition';event_type='delisting_phase'
            proof.append({'field':'tradingPhaseName','text':m[0],'definition':'已核实退市整理简称，无ST前缀；0不代表正常交易阶段，须同时保留tradingPhase。'})
    if effective is None and kind=='name_change_candidate' and re.search(r'尚需.{0,25}(?:批准|办理|核准)|(?:以上海证券交易所|以交易所).{0,15}为准|简称.{0,5}拟变更|拟将(?:公司)?(?:证券|股票)简称|暂缓变更|暂不发生变更',c):
        status='verified_non_effective';event_type='proposed_or_deferred_name_change';issues=[]
    if effective is None and kind=='risk_unclassified' and any(word in title for word in ('监管工作函','问询函','关注函')):
        status='verified_non_effective';event_type='regulatory_notice_not_implementation';issues=[]
    paper_heading=c[:c.find('本公司') if '本公司' in c else 240]
    if status=='needs_review' and kind=='risk_state_candidate' and effective is None and ('进展公告' in paper_heading or '可能' in paper_heading):
        status='verified_non_effective';event_type='pdf_heading_progress_or_possible_risk';issues=[]
    if status=='needs_review' and kind=='risk_state_candidate' and '将被实施' in title and '提示' in title and effective is None:
        status='verified_non_effective';event_type='future_risk_notice_without_effective_date';issues=[]
    if kind=='name_change_candidate' and any(word in title for word in ('H股公告','港股公告','英文简称','所属企业','子公司')):
        status='verified_non_effective';event_type='not_a_share_short_name_change';issues=[]
    if status=='needs_review' and not issues and old_flag is not None and new_flag==old_flag and effective is None:
        status='verified_continuation';event_type='same_aggregate_st_flag_date_not_inferred'
    if issues:status='needs_review'
    return {'code':code,'publishedDate':published,'announcedAt':None,'announcementTimePrecision':'date_only_pdf_and_archive','effectiveDate':effective,'beforeName':before,'afterName':after,'beforeIsST':old_flag,'afterIsST':new_flag,'delistingRiskAfter':True if new_flag=='1' and after and '*ST' in after else False if new_flag=='0' or after and re.match(r'^(?:S|G)?ST',after) else None,'otherRiskAfter':True if new_flag=='1' and after and re.match(r'^(?:S|G)?ST',after) else False if new_flag=='0' else None,'status':status,'eventType':event_type,'tradingPhase':phase,'proof':proof,'issues':issues,'allDateCandidates':[{'score':p[0],'date':p[1],'text':p[2]} for p in parsed]}

def build(render=False):
    from pypdf import PdfReader
    path=BASE/'sh-st-pdf-manifest.json';manifest=json.loads(path.read_text(encoding='utf-8'));records=[]
    for item in manifest['records']:
        pdf=BASE/item['localPdf'];receipt=item['receipt']
        if sha256(pdf.read_bytes()).hexdigest()!=receipt['sha256']:raise ValueError('PDF哈希不匹配：'+str(pdf))
        txt=pdf.with_suffix('.txt')
        if txt.exists():text=txt.read_text(encoding='utf-8')
        else:
            reader=PdfReader(pdf);text='\n'.join(p.extract_text() or '' for p in reader.pages);txt.write_text(text,encoding='utf-8')
        row=parse_text(text,item['secCode'],item['adjunctUrl'].split('/')[1],item['announcementTitle'],item['candidateKind'])
        records.append({**row,'announcementId':item['announcementId'],'title':item['announcementTitle'],'candidateKind':item['candidateKind'],'source':receipt['source'],'sourceSha256':receipt['sha256'],'localPdf':item['localPdf'],'localText':str(txt.relative_to(BASE)).replace('\\','/')})
    review_path=BASE/'sh-st-reviewed-overrides.json'
    if review_path.exists():
        reviews=json.loads(review_path.read_text(encoding='utf-8'))['records'];by_id={r['announcementId']:r for r in records}
        for item in reviews:
            row=by_id[item['announcementId']]
            for evidence in item['evidence']:
                source=by_id[evidence['announcementId']];text=(BASE/source['localText']).read_text(encoding='utf-8')
                if compact(evidence['text']) not in compact(text):raise ValueError('人工核验引文无法在原文定位：'+item['announcementId'])
            row['parserBeforeReview']={k:row[k] for k in item['set']};row.update(item['set']);row['reviewEvidence']=item['evidence'];row['reviewReason']=item['reason']
    counts=dict(Counter(r['status'] for r in records));out={'schema':'annual-sh-st-parsed-events.v1','records':records,'counts':counts,'pdfCollectionComplete':manifest['complete'],'updatedAt':datetime.now(timezone.utc).isoformat(),'complete':manifest['complete'] and counts.get('needs_review',0)==0,'note':'verified_continuation不制造生效日；待核事件不得作为正常状态。'}
    atomic(BASE/'sh-st-events.json',out)
    if render and records:
        import pypdfium2 as pdfium
        folder=BASE/'raw/sh-st/review';folder.mkdir(exist_ok=True)
        selected=[]
        for predicate in [lambda r:r['eventType']=='implementation',lambda r:r['eventType']=='withdrawal',lambda r:r['eventType']=='risk_type_or_name_change' and r['afterIsST']=='1',lambda r:r['code'].startswith('688'),lambda r:r['status']=='needs_review']:
            match=next((r for r in records if predicate(r)),None)
            if match and match['announcementId'] not in {r['announcementId'] for r in selected}:selected.append(match)
        for row in selected:
            document=pdfium.PdfDocument(BASE/row['localPdf']);document[0].render(scale=1.5).to_pil().save(folder/('event-'+row['announcementId']+'.png'));document.close()
    print(json.dumps({'pdfs':len(records),'counts':counts,'needsReview':[{'id':r['announcementId'],'code':r['code'],'title':r['title'],'before':r['beforeName'],'after':r['afterName'],'effective':r['effectiveDate'],'issues':r['issues']} for r in records if r['status']=='needs_review'][:12]},ensure_ascii=True),flush=True)
    return out

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--render',action='store_true');a=p.parse_args();build(a.render)
