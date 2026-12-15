const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&
  Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
export function publishedSymbol(feed,code){
  const item=feed?.symbols?.find(row=>row.code===code),receipt=item?.provenance?.dailyCollection;
  const pub=feed?.meta?.publication;
  if(feed?.meta?.mode!=='a-share-unified'||item?.provenance?.adjust!=='none'||!pub?.runId||
     !validDate(pub.target)||!receipt?.runId||!validDate(receipt.checkedThrough)||!Array.isArray(item.day)||!item.day.length)throw Error('没有对应的已发布日K回执');
  let previous='';
  for(const row of item.day.slice(-5)){
    if(!validDate(row?.d)||row.d<=previous||row.d>receipt.checkedThrough||receipt.checkedThrough>pub.target)
      throw Error('行情日期超出核验范围或顺序异常');
    if(!Number.isFinite(row.c)||row.c<=0)throw Error('缺少有效收盘价');
    previous=row.d;
  }
  return {item,receipt,current:pub.runId===receipt.runId&&receipt.checkedThrough===pub.target};
}
