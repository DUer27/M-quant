import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ASSEMBLED_EXECUTION_CONTRACT, ASSEMBLED_EXECUTION_PROMPT, assessAssembledExecution } from '../platform/quant-factor-platform/backtest/assembled-contract.mjs';
import { buildCompletedStrategyProducts } from '../platform/quant-factor-platform/quant-engineer-product.mjs';

// 实际调用已配置的生成服务，只使用不保存分析的/analyze接口。
// 密钥及会话只保存在内存中，不写报告、不打印、不提交。
const { values } = parseArgs({ options: { origin: { type: 'string' }, output: { type: 'string' } } });
if (!values.origin) throw Error('请通过--origin指定用户已配置的M-quant生成服务地址');
const origin = new URL(values.origin).origin, project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (!['https:', 'http:'].includes(new URL(origin).protocol) || new URL(origin).username || new URL(origin).password) throw Error('生成服务地址格式无效');
const output = resolve(values.output || join(project, 'outputs/audits/assembled-backtest-20261204/live-generation'));
mkdirSync(output, { recursive: true });
const config = { ...process.env };
for (const name of ['.env.local', '.env']) {
  const file = join(project, 'platform/quant-factor-platform', name);
  if (existsSync(file)) for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (match && config[match[1]] == null) config[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '');
  }
}
const server = readFileSync(join(project, 'platform/quant-factor-platform/server.mjs'), 'utf8');
const accessKey = config.MQUANT_ACCESS_KEY || server.match(/const accessKey = process\.env\.MQUANT_ACCESS_KEY \|\| '([^']+)'/)?.[1];
let cookie = '';
const request = async (path, body, timeout = 15000) => {
  const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeout), redirect: 'manual' });
  const text = await response.text(); let data;
  try { data = JSON.parse(text); } catch { throw Error(`服务返回非JSON响应（${response.status}），请检查登录和服务可用性`); }
  return { response, data };
};
const evidence = { origin, startedAt: new Date().toISOString(), remoteAnalysisSaved: false, liveModelCalled: false, attempts: [] };
const saveEvidence = () => writeFileSync(join(output, 'generation-status.json'), JSON.stringify(evidence, null, 2) + '\n');
try {
  const login = await request('/auth/login', { key: accessKey });
  if (!login.response.ok || !login.data.authenticated) throw Error('现有应用访问配置无法登录生成服务；请配置MQUANT_ACCESS_KEY，不继续尝试其他密钥');
  cookie = login.response.headers.getSetCookie().map(item => item.split(';')[0]).join('; ');
  const status = await request('/quant-engineer-api/status');
  if (!status.response.ok || !status.data.configured) throw Error('生成服务尚未配置可用的模型API');
  evidence.model = status.data.model; saveEvidence();
  const ruleRequest = {
    source: '项目已登记历史OHLCV因子与用户确认的首版范围，工程隔离验收输入，不是收益研究报告',
    registry: ASSEMBLED_EXECUTION_CONTRACT,
    requestedRules: { factorWeights: { trend_alignment: .7, volume_price_confirmation: .2, crowding_risk: .1 }, directions: { trend_alignment: 'higher_is_better', volume_price_confirmation: 'higher_is_better', crowding_risk: 'lower_is_better' }, filters: [{ factorId: 'crowding_risk', operator: 'lte', value: .8 }], selectionCount: 2, maxHoldings: 2, targetExposure: .8, maxSingleWeight: .4, rebalanceEveryTradingDays: 5, entry: 'top_n', exit: 'not_selected_on_rebalance' },
    inputContract: '每日因子已由项目原公式提供者预先计算。Python策略接收含code及三列登记因子的当日DataFrame；检查缺失与范围，先过滤，再平均百分位秩、按方向加权、同分代码升序，返回入选代码及得分。请编写完整代码；不要运行或输出任何历史收益。',
  };
  const baseMaterial = '请依据以下真实项目登记定义生成一份完整的因子组合策略。所有固定参数均为本次工程验收明确指定，不是投资建议或优化结论。必须保留下面登记的原公式，不以同名替换其他公式。策略骨架ID和版本使用登记值。factors使用登记ID，formula必须与registry中的原表达式一致；可以为既有因子读取接口编写完整校验函数，注明原始公式由项目提供者计算。strategy_products必须包含完整assembly、execution和实际Python实现。骨架同时在strategies中定义，引用关系必须一致。不要提供收益或虚构资料来源。\n' + JSON.stringify(ruleRequest, null, 2) + '\n' + ASSEMBLED_EXECUTION_PROMPT;
  writeFileSync(join(output, 'request-material.txt'), baseMaterial);
  let correction = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    process.stdout.write(`开始真实模型生成，第${attempt}次；结果只保存本地隔离验收目录。\n`);
    const startedAt = new Date().toISOString(); evidence.liveModelCalled = true;
    const { response, data } = await request('/quant-engineer-api/analyze', { material: baseMaterial + correction, options: { goal: 'factor_then_strategy', horizon: '日频', market: '中国 A 股', risk: '隔离工程验收' } }, 240000);
    if (!response.ok) throw Error(`生成服务失败（${response.status}）：${data.error || '未知错误'}`);
    writeFileSync(join(output, `model-result-${attempt}.json`), JSON.stringify(data, null, 2) + '\n');
    const prepared = buildCompletedStrategyProducts(data);
    const checks = prepared.accepted.map(product => ({ id: product.productKey, readiness: assessAssembledExecution(product.definition) }));
    const valid = checks.find(item => item.readiness.configReady);
    evidence.attempts.push({ attempt, startedAt, finishedAt: new Date().toISOString(), productIssues: prepared.issues, executionChecks: checks, passed: !!valid }); saveEvidence();
    if (valid) {
      writeFileSync(join(output, 'model-result.json'), JSON.stringify(data, null, 2) + '\n');
      evidence.passed = true; evidence.acceptedProductKey = valid.id; evidence.finishedAt = new Date().toISOString(); saveEvidence();
      process.stdout.write(JSON.stringify({ passed: true, model: evidence.model, attempt, acceptedProductKey: valid.id, resultFile: join(output, 'model-result.json'), remoteAnalysisSaved: false }) + '\n');
      break;
    }
    correction = '\n上次实际生成结果未通过执行检查，请基于原始材料重新输出完整结果，修正以下问题：' + JSON.stringify({ productIssues: prepared.issues, executionChecks: checks });
    if (attempt === 2) throw Error('两次真实生成均未满足登记执行契约，保留原始响应及具体问题供检查');
  }
} catch (error) { evidence.passed = false; evidence.error = error.message; evidence.finishedAt = new Date().toISOString(); saveEvidence(); throw error; }
