import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readLibrary, validateStocks } from './stock-library.mjs';
import { stockMarket, collectionCodeSupported } from './assets/stock-library-rules.js';

const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
export function createSourceCatalog({ projectRoot, now = () => new Date() }) {
  const path = join(projectRoot, 'platform/quant-factor-platform/config/source-catalog.json');
  const library = () => {
    const value = readLibrary(projectRoot);
    if (!value) throw new Error('请先建立股票管理库');
    validateStocks(value.stocks);
    return value;
  };
  function config() {
    if (!existsSync(path)) throw new Error('数据来源分类配置缺失');
    const value = read(path);
    if (value.schema !== 'source-catalog.v1' || !Number.isInteger(value.revision) || value.revision < 1 ||
        !Array.isArray(value.original_codes) || new Set(value.original_codes).size !== value.original_codes.length ||
        value.original_codes.some(code => typeof code !== 'string' || !/^(?:00|30|60)\d{4}$/.test(code)) ||
        !Array.isArray(value.tdx_codes) || value.tdx_codes.length < 1 || value.tdx_codes.length > 3 ||
        new Set(value.tdx_codes).size !== value.tdx_codes.length || value.tdx_codes.some(code => typeof code !== 'string' || !/^(?:00|30|60)\d{4}$/.test(code))) {
      throw new Error('数据来源分类配置无效');
    }
    return value;
  }
  function status() {
    const saved = config(), current = library(), all = new Map(current.stocks.map(stock => [stock.code, stock]));
    const selected = saved.tdx_codes.filter(code => all.has(code));
    const describe = stock => ({ code: stock.code, name: stock.name, market: stockMarket(stock.code), collection_supported:collectionCodeSupported(stock.code),
      source_categories: [...(saved.original_codes.includes(stock.code) ? ['original'] : []), ...(selected.includes(stock.code) ? ['tdx'] : [])] });
    return { schema: saved.schema, revision: saved.revision, updated_at: saved.updated_at, library_version: current.version,
      original_codes: saved.original_codes, tdx_codes: saved.tdx_codes, max_tdx_stocks: 3,
      unresolved_codes: saved.tdx_codes.filter(code => !all.has(code)), stocks: current.stocks.map(describe),
      categories: [
        { id: 'web', name: '现有网络行情', state: 'existing_pipeline', codes: current.stocks.filter(stock => stock.quote).map(stock => stock.code),
          providers: ['eastmoney.daily.qfq', 'tencent.daily.qfq', 'sina.daily.qfq', 'sina.quote', 'tencent.quote', 'eastmoney.quote', 'sina.minute', 'eastmoney.minute'],
          note: '模拟盘优先核对新浪与腾讯的报价，缺报时尝试东方财富。前复权日线和分钟各按已保存的股票范围采集。' },
        { id: 'tdx', name: '通达信 · pytdx直连', state: 'not_connected', configured: selected.length === saved.tdx_codes.length,
          enabled: false, quote_target_seconds: 3, minute_target_seconds: 60, codes: selected,
          providers: ['tdx.quote', 'tdx.minute'],
          note: '仅配置试验名单，尚未接入行情。报价3秒/分钟60秒为后续试验目标，不是已测速度；本页不会启动采集。' },
        { id:'finance-sina', name:'新浪财经 · 三大财报', state:'manual_finance', codes:[],
          providers:['stock_financial_report_sina'], note:'资产负债表、利润表、现金流量表。保留各表公告日，同名字段冲突可逐项复核。' },
        { id:'finance-em', name:'东方财富 · 财务指标', state:'manual_finance', codes:[],
          providers:['stock_financial_analysis_indicator_em'], note:'按报告期和单季度采集。累计营收、归母净利润与新浪交叉核验，单季值独立核算。' },
      ], note: '来源名单独立管理，同一股票可出现在多个来源；修改通达信名单不改变现有采集开关、股票池版本和历史数据。' };
  }
  function save({ codes, expected_revision, expected_library_version }) {
    const saved = config(), current = library();
    if (expected_revision !== saved.revision || expected_library_version !== current.version) throw new Error('名单已更新，请重新加载后再保存');
    if (!Array.isArray(codes) || codes.length < 1 || codes.length > 3) throw new Error('首批通达信试验限定1—3只股票');
    if (codes.some(code => typeof code !== 'string') || new Set(codes).size !== codes.length) throw new Error('股票代码无效或重复');
    if (codes.some(code => !current.stocks.some(stock => stock.code === code))) throw new Error('请先将股票加入股票管理库并保存');
    if (codes.some(code => !collectionCodeSupported(code))) throw new Error('当前通达信试验适配器仅支持沪深普通股票；其他板块可收录，暂不启用取数');
    if (JSON.stringify(codes) === JSON.stringify(saved.tdx_codes)) return { changed: false, catalog: status() };
    const next = { ...saved, revision: saved.revision + 1, tdx_codes: codes, updated_at: now().toISOString() };
    const history = join(projectRoot, 'outputs/live-market-data/source-catalog-history');
    mkdirSync(history, { recursive: true });
    const persist = (target, value) => {
      const temp = target + '.' + randomUUID() + '.tmp';
      writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8'); renameSync(temp, target);
    };
    if (!existsSync(join(history, saved.revision + '.json'))) persist(join(history, saved.revision + '.json'), saved);
    persist(join(history, next.revision + '.json'), next); persist(path, next);
    return { changed: true, catalog: status() };
  }
  return { status, save };
}
