/** 只借用交易日历。仅在临时项目，以合成证券和合成价格验证这两条已经审核的固定源码。 */
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,writeFileSync,mkdirSync,copyFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {writeLongSnapshotFixture} from '../../platform/quant-factor-platform/tests/fixtures/long-snapshot-fixture.mjs';
import {createQuantEngineerDb} from '../../platform/quant-factor-platform/quant-engineer-db.mjs';
import {createStrategyBacktestService} from '../../platform/quant-factor-platform/backtest/service.mjs';
import {createPythonSession} from '../../platform/quant-factor-platform/backtest/python-runtime/session.mjs';
import {inspectLongSnapshot} from '../../platform/quant-factor-platform/backtest/long-data.mjs';
import {inspectPythonThreeYear} from '../../platform/quant-factor-platform/backtest/python-three-year-preflight.mjs';
import {publishDaily} from './publish.mjs';

const real=inspectLongSnapshot(process.cwd());
assert.ok(real.available);
const annual=new DatabaseSync(real.file,{readOnly:true});
const dates=annual.prepare("SELECT date FROM calendar WHERE date BETWEEN '2023-01-01' AND '2025-12-31' ORDER BY date").all().map(r=>r.date);
annual.close();
assert.equal(dates.length,727);
const temp=mkdtempSync(join(tmpdir(),'mq-daily-'));
const platformRoot=join(temp,'platform/quant-factor-platform');
const opts={projectRoot:temp,moduleRoot:process.cwd(),write:true,requireExisting:false};

function synthetic(){
  const {calendar,snapshotId}=writeLongSnapshotFixture(temp,{symbolCount:3});
  const base=join(temp,'outputs/long-backtest'),file=join(base,'snapshots',snapshotId,'data.sqlite');
  const db=new DatabaseSync(file);
  try{
    const years=JSON.parse(db.prepare("SELECT value FROM meta WHERE key='calendarYears'").get().value);
    for(const [y,row] of Object.entries(years))row.sessions=dates.filter(d=>d.startsWith(y)).length;
    db.prepare("UPDATE meta SET value=? WHERE key='calendarYears'").run(JSON.stringify(years));
    db.exec('BEGIN');
    const discard=calendar.filter(d=>d>='2023-01-01'&&!dates.includes(d));
    for(const table of ['factors','memberships','bars','benchmark','calendar']){
      const del=db.prepare('DELETE FROM '+table+' WHERE date=?');
      for(const day of discard)del.run(day);
    }
    const read=db.prepare('SELECT payload FROM bars WHERE date=? AND code=?');
    const edit=db.prepare('UPDATE bars SET payload=? WHERE date=? AND code=?');
    for(const [code,prices] of Object.entries({
      '600000':[[10,10.30],[10.2,10],[10,10]],
      '600001':[[10,10.99],[10.8,10.2],[10.15,10],[10,10]],
      '600002':[[10,10.99],[10.8,11.3],[11.2,10.45],[10.4,10],[10,10]]
    })){
      let preclose=10;
      for(const [i,[open,close]] of prices.entries()){
        const d=dates[i],row=JSON.parse(read.get(d,code).payload);
        Object.assign(row,{open,close,preclose,high:Math.max(open,close),low:Math.min(open,close),
          limitUp:Math.round(preclose*110)/100,limitDown:Math.round(preclose*90)/100,amount:close*row.volume});
        edit.run(JSON.stringify(row),d,code);
        preclose=close;
      }
    }
    db.exec('COMMIT');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{db.close();}
  const id=createHash('sha256').update(readFileSync(file)).digest('hex');
  const dest=join(base,'snapshots',id);
  mkdirSync(dest);
  copyFileSync(file,join(dest,'data.sqlite'));
  const manifest=JSON.stringify({file:'data.sqlite',snapshotId:id,sha256:id});
  writeFileSync(join(dest,'manifest.json'),manifest);
  writeFileSync(join(base,'latest-snapshot.json'),manifest);
  return id;
}

let engineer;
try{
  const snapshotId=synthetic();
  const first=await publishDaily(opts);
  assert(first.strategies.every(s=>s.created));
  const again=await publishDaily({...opts,requireExisting:true});
  assert.deepEqual(again.strategies,first.strategies.map(s=>({...s,created:false})));
  engineer=createQuantEngineerDb({platformRoot});
  const definitions=engineer.listPoolStrategies();
  assert.equal(definitions.length,2);
  const service=createStrategyBacktestService({projectRoot:temp,getDefinitions:()=>engineer.listPoolStrategies(),
    getLiveStrategies:()=>[],readJsonBody:async req=>req.body,sendJson:(res,data,status=200)=>Object.assign(res,{status,data:JSON.parse(JSON.stringify(data))}),
    pythonSessionFactory:opts=>createPythonSession({...opts,mode:'trusted-process',allowTrustedProcess:true})});
  async function request(path,body,expected=200){
    const url='/strategy-backtest-api/'+path,res={};
    await service({url,method:body?'POST':'GET',body,headers:{'x-backtest-request-id':randomUUID()}},res,url);
    assert.equal(res.status,expected,url+' '+JSON.stringify(res.data)?.slice(0,900));
    return res.data;
  }
  const list=(await request('strategies')).strategies;
  const evidence={syntheticPrices:true,syntheticStockCount:3,repeatPublishVerified:true,productionRun:false,dockerTested:false,results:[]};
  for(const row of first.strategies){
    const d=definitions.find(s=>s.id===row.id);
    const audit=inspectPythonThreeYear({projectRoot:process.cwd(),definition:d});
    assert(audit.passed,JSON.stringify(audit));
    assert.equal(audit.sourceSha256,row.sourceSha256);
    assert.equal(list.find(s=>s.id===row.id)?.canRunBacktest,true);
    const period={start:'2023-01-01',end:'2025-12-31',endPolicy:'explicit'};
    const flight=await request('preflight',{strategyId:row.id,start:period.start,end:period.end,universeId:'all_a'});
    assert(flight.inputAudit?.passed,JSON.stringify(flight).slice(-1000));
    const config={strategy:{id:row.id},period,universe:{id:'all_a',minListedTradingDays:60},account:{initialCash:1000000}};
    let job=await request('runs',config,202);
    const id=job.runId,deadline=Date.now()+90000;
    while(['queued','running','cancelling'].includes(job.status)){
      assert(Date.now()<deadline,'合成任务超时');
      await delay(75);
      job=await request('runs/'+id);
    }
    assert.equal(job.status,'succeeded',JSON.stringify(job).slice(-1800));
    assert.equal(job.database.status,'saved');
    const report=await request('runs/'+id+'/result');
    assert.deepEqual(await request('database/runs/'+encodeURIComponent(job.database.id)+'/report'),report);
    assert.equal(report.provenance.snapshotId,snapshotId);
    assert.equal(report.provenance.sourceSha256,row.sourceSha256);
    assert.equal(report.provenance.publishedDefinitionSha256,row.definitionSha256);
    assert.equal(report.observations,727);
    assert.equal(report.adapterCallbacks,727);
    assert.deepEqual(report.daily.map(r=>r.date),dates);
    assert(report.checks.cashLedger&&!Object.values(report.checks).includes(false));
    const macd=row.productKey.startsWith('macd_');
    const expected=macd?['600000','600001','600002']:['600001','600002'];
    const fills=report.fills.map(({date,code,quantity,side,price})=>({date,code,quantity,side,price}));
    assert.equal(fills.length,expected.length*2,JSON.stringify(fills.slice(0,10)));
    for(const code of expected){
      const orders=fills.filter(r=>r.code===code);
      const exit=macd||code==='600001'?dates[2]:dates[3];
      assert.deepEqual(orders.map(r=>[r.date,r.side]),[[dates[1],'buy'],[exit,'sell']],JSON.stringify(fills));
      assert(orders[0].quantity>0&&orders[0].quantity===orders[1].quantity);
      assert(Math.abs(orders[0].quantity*orders[0].price/1000000-(macd?0.02:0.20))<0.01);
    }
    evidence.results.push({name:row.name,staticAnnualAudit:audit,simulatedDays:report.observations,
      savedAndReadBack:true,checks:report.checks,syntheticFills:fills});
  }
  console.log(JSON.stringify(evidence,null,2));
}finally{
  engineer?.close();
  rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:150});
}
