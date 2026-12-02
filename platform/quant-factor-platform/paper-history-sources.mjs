import {createHash} from 'node:crypto';
// Execution histories are explicitly bound to one provider and one price basis.
// Never relabel adjusted observation data or concatenate providers in an account.
export const HISTORY_SOURCES = Object.freeze({
  'tdx-history': Object.freeze({ id:'tdx-history', provider:'tdx.local.daily', name:'通达信历史日线', adjust:'none', localClient:true }),
  'sina-daily': Object.freeze({ id:'sina-daily', provider:'sina.daily.raw', name:'新浪独立历史日线', adjust:'none', localClient:false }),
});
export const historySource = id => typeof id==='string'&&Object.hasOwn(HISTORY_SOURCES,id)?HISTORY_SOURCES[id]:null;
export const historyBinding = source => Object.values(HISTORY_SOURCES).find(s=>s.provider===source) || null;
export const validHistoryBinding = value => !!historyBinding(value?.source) && value.adjust==='none';
export const historySnapshotHash = (bars, source) => createHash('sha256').update(JSON.stringify(source==='tdx.local.daily'?bars:{source,adjust:'none',bars})).digest('hex');
