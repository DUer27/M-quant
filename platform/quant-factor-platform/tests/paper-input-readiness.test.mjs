import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,readdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperInputService} from '../backtest/paper-input-service.mjs';
import {renderPaperReadiness} from '../assets/paper-readiness-view.js';
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('多页相同检查合并，其他检查串行且队列有界；失败后继续，检查不创建运行文件',async()=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-readiness-queue-')),workers=[];
  try{
    const service=createPaperInputService({projectRoot:root,auditWorkerFactory:()=>{const worker=new EventEmitter();workers.push(worker);return worker;}});
    assert.throws(()=>service.readiness({path:'arbitrary'}),/不接受/);
    const first=service.readiness({start:'2026-11-02',end:'2026-11-06'});
    assert.equal(service.readiness({start:'2026-11-02',end:'2026-11-06'}),first);
    const second=service.readiness({start:'2026-11-09',end:'2026-11-13'});
    const third=service.readiness({start:'2026-11-16',end:'2026-11-20'});
    const fourth=service.readiness({start:'2026-11-23',end:'2026-11-27'});
    assert.throws(()=>service.readiness({start:'2026-11-02',end:'2026-11-27'}),/繁忙/);
    await tick();assert.equal(workers.length,1);workers[0].emit('message',{type:'result',readiness:{canFreeze:true}});assert.equal((await first).canFreeze,true);
    await tick();assert.equal(workers.length,2);workers[1].emit('message',{type:'failure',message:'isolated failure'});await assert.rejects(second,/isolated failure/);
    await tick();assert.equal(workers.length,3);workers[2].emit('message',{type:'result',readiness:{canFreeze:false}});assert.equal((await third).canFreeze,false);
    await tick();assert.equal(workers.length,4);workers[3].emit('message',{type:'result',readiness:{canFreeze:true}});await fourth;
    assert.deepEqual(readdirSync(root),[]);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('准入明细转义数据文本，长缺口保留总数和展示上限，未冻结状态明确',()=>{
  const node={innerHTML:''};
  renderPaperReadiness(node,{canFreeze:false,requestedRange:{start:'2026-11-09',end:'2026-11-13'},coverage:{},checks:[{id:'rebuild',state:'pending',label:'原公式重算',message:'待冻结'}],blockerCount:101,blockers:[{stock:'600000',date:'2026-11-10',message:'<img src=x onerror=alert(1)>'}],checkedAt:'2026-12-08T11:00:00Z',boundary:'固定版本'});
  assert.match(node.innerHTML,/当前区间不能冻结/);assert.match(node.innerHTML,/101项，展示前1项/);assert.match(node.innerHTML,/待冻结/);assert.match(node.innerHTML,/&lt;img/);assert.doesNotMatch(node.innerHTML,/<img/);
});
