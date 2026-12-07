import { isDeepStrictEqual } from 'node:util';

const planVersion = 'investor-plan.v1';
const maxIdeaLength = 1000;

const defaults = Object.freeze({
  holdDays: 10, lookback: 20, volumeRatio: 1.5, moveThreshold: 0.03,
  feeRate: 0.0003, slippage: 0.0002, maxPositions: 10,
});

const optionRanges = Object.freeze({
  holdDays: Object.freeze({ min: 2, max: 20, integer: true }),
  lookback: Object.freeze({ min: 5, max: 60, integer: true }),
  volumeRatio: Object.freeze({ min: 1, max: 5, integer: false }),
  moveThreshold: Object.freeze({ min: 0.005, max: 0.3, integer: false }),
  feeRate: Object.freeze({ min: 0, max: 0.02, integer: false }),
  slippage: Object.freeze({ min: 0, max: 0.02, integer: false }),
  maxPositions: Object.freeze({ min: 2, max: 20, integer: true }),
});

const commonOptions = ['holdDays', 'lookback', 'feeRate', 'slippage', 'maxPositions'];
const labels = {
  holdDays: '持有期', lookback: '回看窗口', volumeRatio: '放量倍数', moveThreshold: '涨跌幅阈值',
  feeRate: '单边费用率', slippage: '单边滑点', maxPositions: '最大持仓只数',
};
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 18 });
const toPercent = (value) => percent.format(value);

const definitions = [
  {
    id: 'volume_breakout', title: '放量突破',
    description: '收盘突破前期最高价，同时成交量明显放大。',
    example: '放量突破前期高点',
    pattern: /^(?:收盘)?放量突破(?:(?:前期|近期|历史窗口内)?(?:高点|高位|最高价|新高))?$/,
    options: ['volumeRatio'],
    signal: ({ lookback, volumeRatio }) =>
      `当日收盘价高于此前${lookback}个交易日的最高价，且当日成交量至少为此前${lookback}个交易日平均成交量的${volumeRatio}倍。`,
  },
  {
    id: 'pullback_breakout', title: '缩量回踩再放量上涨',
    description: '回踩时成交量收缩，随后在放量日收涨。',
    example: '缩量回踩后再放量上涨',
    pattern: /^缩量(?:回踩|回调)(?:后|之后)?[,，]?(?:再|随后)?放量(?:上涨|回升|反弹)$/,
    options: ['volumeRatio', 'moveThreshold'],
    signal: ({ lookback, volumeRatio, moveThreshold }) =>
      `此前5个交易日平均成交量低于更早${lookback}个交易日平均成交量的0.8倍。上一交易日收盘距此前${lookback}个交易日最高收盘价回撤至少${toPercent(moveThreshold)}。当日收盘价高于开盘价，且成交量至少为此前${lookback}个交易日平均成交量的${volumeRatio}倍。`,
  },
  {
    id: 'reversal', title: '超跌回升',
    description: '此前一段时间累计下跌，当日收盘高于开盘。',
    example: '超跌后反弹',
    pattern: /^(?:超跌(?:以后|之后|后)?|大跌(?:以后|之后|后))(?:回升|反弹|反转)$/,
    options: ['moveThreshold'],
    defaults: { moveThreshold: 0.08 },
    signal: ({ lookback, moveThreshold }) =>
      `截至上一交易日的过去${lookback}个交易日累计收益不高于−${toPercent(moveThreshold)}，且当日收盘价高于开盘价。`,
  },
  {
    id: 'low_volatility', title: '低波动顺势',
    description: '过去波动较低，当日收盘高于此前平均收盘价。',
    example: '低波动股票顺势上涨',
    pattern: /^低波动(?:的)?(?:股票|个股)?(?:顺势(?:上涨)?|跟随趋势|向上|上涨|延续上涨)$/,
    options: [],
    signal: ({ lookback }) =>
      `截至上一交易日的过去${lookback}个交易日年化波动率不超过25%，且当日收盘价高于此前${lookback}个交易日的平均收盘价。`,
  },
];

const templateById = new Map(definitions.map((definition) => [definition.id, definition]));
const optionsByTemplate = Object.freeze(Object.fromEntries(definitions.map(({ id, options }) =>
  [id, Object.freeze([...commonOptions, ...options])],
)));
const templates = Object.freeze(definitions.map(({ id, title, description, example }) =>
  Object.freeze({ id, title, description, example }),
));

export const investorResearchSchema = Object.freeze({
  templates, defaults,
  capabilities: Object.freeze({
    language: 'zh-CN',
    scope: '本地发布的A股日线股票池',
    recognition: '四类固定量价规则',
    maxIdeaLength,
    optionRanges,
    optionsByTemplate,
    defaultsByTemplate: Object.freeze({ reversal: Object.freeze({ moveThreshold: 0.08 }) }),
  }),
});

const unsupportedPatterns = [
  [/财报|财务|基本面|估值|营收|利润|业绩|分红|回购|市盈率|市净率|ROE|PE\b|PB\b/i, '财务、估值或公司基本面条件'],
  [/新闻|公告|消息|舆情|热点|事件|内幕|研报|政策|利好|利空/, '新闻、公告、舆情或事件条件'],
  [/实盘|下单|委托|自动交易|账户|账户仓位|盘中|分时|分钟线|盘口|逐笔/, '实盘及盘中交易条件'],
  [/止损|止盈|清仓|减仓|卖出|退出|离场|平仓|移动止|追踪止/, '自定义卖出或退出条件'],
  [/北向|主力资金|融资融券|龙虎榜|板块|行业|概念股|期货|期权|港股|美股|指数成分|沪深300/, '其他资金、股票范围或市场条件'],
];

const planKeys = [
  'schema', 'templateId', 'idea', 'title', ...Object.keys(defaults), 'rules', 'assumptions',
];

function invalid(message) {
  return Object.assign(new Error(message), { status: 400, code: 'INVALID_REQUEST' });
}

function record(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${label}须为JSON对象。`);
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid(`${label}含有不支持的字段。`);
}

function validateOptions(given, template) {
  record(given, Object.keys(defaults), '研究参数');
  const preset = { ...defaults, ...template?.defaults };
  const options = { ...preset, ...given };
  const supported = template && optionsByTemplate[template.id];
  for (const [key, range] of Object.entries(optionRanges)) {
    const value = options[key];
    if (typeof value !== 'number' || !Number.isFinite(value) ||
        value < range.min || value > range.max || (range.integer && !Number.isInteger(value))) {
      throw invalid(`${labels[key]}须为${range.min}到${range.max}之间的${range.integer ? '整数' : '数值'}。`);
    }
    if (supported && !supported.includes(key) && value !== preset[key]) {
      throw invalid(`${template.title}没有可调整的${labels[key]}。`);
    }
  }
  return options;
}

function recognize(idea) {
  const text = idea.normalize('NFKC').replace(/\s+/gu, '');
  const core = text.replace(/[。.!?？！]+$/u, '')
    .replace(/^(?:我(?:觉得|认为|猜想|感觉)|(?:我的)?想法是)[:：]?/, '')
    .replace(/^(?:(?:我(?:想|要|希望|准备)|想|请(?:帮我|你)?)?(?:研究|验证|检验|测试|回测|复测|看看|试试)(?:一下)?)/, '')
    .replace(/(?:更容易|更可能|可能)(?:继续涨(?:价)?|继续上涨|延续涨势)$/, '')
    .replace(/(?:的)?(?:策略|规则|股票|个股|A股)$/i, '');
  return definitions.find(({ pattern }) => pattern.test(core));
}

function clarification(questions, unsupported, message) {
  return { status: 'needs_clarification', plan: null, questions, unsupported, message };
}

function buildPlan(idea, template, options) {
  const { holdDays, feeRate, slippage, maxPositions } = options;
  const rules = [
    { label: '入场信号', value: template.signal(options) },
    { label: '股票范围', value: '本地日线发布快照中的A股。预检逐只核查，列出可纳入的股票和排除原因。' },
    { label: '持有期', value: `信号收盘后形成，下一市场日开盘进入，第${holdDays}个市场日收盘退出。` },
    { label: '费用与滑点', value: `每边费用率${toPercent(feeRate)}、滑点${toPercent(slippage)}，双边计入策略和基准。` },
    { label: '比较基准', value: '同一批次对同一可用股票池等权持有，使用同一进出时间和费用。' },
  ];
  const assumptions = [
    '回看指标只使用信号日之前的交易数据。当日信号只能在收盘后确认。',
    `信号股票等权，最多持有${maxPositions}只。候选超出上限时按证券代码升序选取。无信号时持有现金。`,
    '使用静态股票池及前复权日线，收益为分段研究组合结果。真实成交和整手资金约束仍需另行验证。',
  ];
  return { schema: planVersion, templateId: template.id, idea, title: template.title, ...options, rules, assumptions };
}

export function planIdea(request) {
  record(request, ['idea', 'templateId', 'options'], '规划请求');
  const { idea: input, templateId, options = {} } = request;
  if (typeof input !== 'string' || input.length > maxIdeaLength) {
    throw invalid(`想法须为不超过${maxIdeaLength}字的文本。`);
  }
  if (templateId !== undefined && !templateById.has(templateId)) throw invalid('策略范例未知。');
  const idea = input.trim();
  const chosen = templateById.get(templateId);
  const match = idea ? recognize(idea) : chosen;
  const parameters = validateOptions(options, match ?? chosen);
  const unsupported = unsupportedPatterns.filter(([pattern]) => pattern.test(idea)).map(([, label]) => label);
  if (unsupported.length > 0) {
    return clarification(['是否先检验现有四个量价范例之一？'], unsupported,
      '这个想法有当前日线研究无法检验的条件。请改写为一种量价信号或选择范例。');
  }
  if (chosen && match && chosen !== match) {
    return clarification([`你要检验「${match.title}」还是「${chosen.title}」？`], ['想法和选定范例不一致'],
      '请让想法和选定范例对应同一种规则。');
  }
  if (!match) {
    return clarification(['你想检验放量突破、缩量回踩再放量上涨、超跌回升，还是低波动顺势？'],
      idea ? ['无法完整转换为一种固定规则的文字或附加条件'] : [],
      '请选择一个范例，或只用文字描述其中一种信号。持有期与阈值可在规则卡调整。');
  }
  return { status: 'ready', plan: buildPlan(idea || match.example, match, parameters),
    questions: [], unsupported: [], message: '已生成固定规则，请核对信号、持有期和费用。' };
}

export function normalizePlan(plan) {
  record(plan, planKeys, '研究计划');
  if (plan.schema !== planVersion || planKeys.some((key) => !Object.hasOwn(plan, key))) {
    throw invalid('研究计划字段不完整或版本不匹配，请重新整理规则。');
  }
  const options = Object.fromEntries(Object.keys(defaults).map((key) => [key, plan[key]]));
  const result = planIdea({ idea: plan.idea, templateId: plan.templateId, options });
  if (result.status !== 'ready' || !isDeepStrictEqual(result.plan, plan)) {
    throw invalid('研究计划与固定规则不一致，请通过规则卡应用参数后重试。');
  }
  return result.plan;
}
