import {collectionDailyView} from './collection-model.js';
const count=value=>Number.isSafeInteger(value)&&value>=0?value.toLocaleString('zh-CN'):'—';

function csi500Label(value){
  if(!value)return '暂无同步状态';
  const {state,through,members,sessions,suspended,st,total,processed,benchmarkDays}=value;
  const previous=through?' · 上次核验至 '+through:'';
  if(state==='ready')return through+' · '+count(sessions)+' 个交易日 · 成分 '+count(members)+' 只 · 复权与交易状态已核验（停牌 '+count(suspended)+' 只，ST '+count(st)+' 只） · 指数收盘价 '+count(benchmarkDays)+' 日';
  if(state==='collecting')return (total?'核验历史成员中 '+count(processed)+' / '+count(total)+' 只':'正在获取每日成分')+previous;
  if(state==='failed'||state==='invalid')return '本轮未通过核验，等待重试'+previous;
  return '等待日K发布，18:30 后自动同步'+previous;
}

export function mountCollectionExpansion({root,isVisible=()=>true,onOpen=()=>{},onStatus=()=>{},fetcher=fetch,setPoll=setInterval}={}){
  if(!root)return;
  const field=name=>root.querySelector(`[data-expansion="${name}"]`);
  const set=(name,value)=>{const node=field(name);if(node&&node.textContent!==value)node.textContent=value;};
  let reading=false;
  field('details')?.addEventListener('click',onOpen);
  async function refresh(){
    if(reading||!isVisible())return;
    reading=true;
    const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),10000);
    try{
      const response=await fetcher('/market-data-api/all-market',{cache:'no-store',signal:controller.signal});
      if(!response.ok)throw Error(response.status===401?'登录已失效，请重新登录':'状态读取失败');
      const status=await response.json(),scope=status.expansion||{},pool=scope.pool_size??status.stage_size,view=collectionDailyView(status),coverage=view.coverage;
      onStatus(status);
      set('pool',count(pool)+' 只');
      set('added',Number.isSafeInteger(scope.added_size)?'+'+count(scope.added_size)+' 只':'—');
      set('baseline','初始 '+count(scope.initial_size)+' 只 → 当前 '+count(pool)+' 只');
      set('published',count(scope.published_size)+' 只');
      set('target',scope.published_target?'模拟盘数据截至 '+scope.published_target:'等待首次同步到模拟盘');
      set('csi500',csi500Label(status.csi500));
      set('verified','已保存核验通过 '+count(coverage.fresh)+' / '+count(coverage.total??pool)+' 只 · '+(view.checked||'日期待确认'));
      const labels={ready:'本阶段核验完成',running:'日K核验中',preparing:'正在准备',partial:'部分记录待核验',failed:'本轮更新失败',paused:'采集已暂停',interrupted:'等待恢复',stale:'等待最新交易日核验',not_started:'等待首次采集'};
      set('state',view.usingSaved?'已保存完整核验轮次':labels[status.state]||'读取扩展状态');
      set('note','日 K 获取池与模拟盘同步记录分别计数；模拟盘每次最多载入 100 只，其余已同步股票可搜索读取。');
      root.dataset.state=status.state;
    }catch(error){root.dataset.state='stale';set('state','数量暂未更新');set('note',error.message+'；保留上次显示的数量。');}
    finally{clearTimeout(timeout);reading=false;}
  }
  const timer=setPoll(refresh,5000);timer?.unref?.();
  refresh();return {refresh};
}
