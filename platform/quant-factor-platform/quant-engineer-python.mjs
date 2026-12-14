import { execFile } from 'node:child_process';
import { pythonBundle, PYTHON_CAPABILITIES, PYTHON_CONTRACT } from './backtest/python-contract.mjs';
import schema from './backtest/python-strategy-bundle.schema.json' with {type:'json'};

export const pythonProductPrompt = `只输出严格 JSON。strategy_products 的每一项必须是独立的 ${PYTHON_CONTRACT} 策略包，kind="python_strategy"，contractVersion="${PYTHON_CONTRACT}"。
策略包格式遵循 ${JSON.stringify(schema)}
每个成品 id 对应 strategies 中同一 id 的研究策略。研究说明放在 metadata 中。implementation.code 是单文件完整 Python 源码，包含所需的因子计算、选股、仓位、调仓和退出代码。必须定义顶层 def handle_data(context, data)，可选 def initialize(context)。不能只返回名单、信号字典或空函数。
从 mquant_api 导入实际使用的接口。日线收盘后调用 handle_data，订单由账户在后续交易日撮合。context.state 为可写字典，context.portfolio.total_value、context.portfolio.positions 和 context.run_config 只读。使用 get_universe(context.run_config.universe.id) 取当时成分；get_history(securities, fields, count, frequency="1d", adjust="none") 返回带 security、datetime 和指标字段的记录列表，按证券分组后计算。大股票池按批读取，每次最多 200000 行。用 order_target_value(security, value) 按人民币目标市值调仓，清仓目标为 0。初始化时不得下单。
可声明能力仅限 ${PYTHON_CAPABILITIES.join(', ')}。不使用 jqdata、网络、本地文件、未来数据或未提供的财务、分钟、复权接口。缺少所需能力或真实交易规则时保留研究材料，在 validation 说明缺项，省略该成品。不能编造替代逻辑、回测结果或实盘状态。`;

export function pythonBlueprintPrompt(skill) {
  return `你是 M-quant 量化工程师。按 quant-engineer.blueprint.v3 输出 contract_version、meta、coverage、source_map、insights、factors、strategies、strategy_products、validation、execution_readiness。
${skill}
factors 给出 id、name、formula、data_requirements、source_evidence、implementation（含 language、function_name 和完整的 compute_<id>(data, as_of) 源码）。strategies 保留研究骨架、id、version、因子引用及权重、组合公式与完整交易规则。可执行源码仅在 strategy_products 中提供。
${pythonProductPrompt}`;
}

// 在隔离的解释器中仅编译并检查语法树，不导入或执行成品。实际交易能力由回测运行层检查。
const checkSource = `
import ast, sys
src = sys.stdin.read()
try:
    tree = ast.parse(src)
    compile(tree, "strategy.py", "exec")
except SyntaxError as e:
    sys.exit(f"Python 第 {e.lineno} 行语法错误 {e.msg}")
for name, params in (("handle_data", ["context", "data"]), ("initialize", ["context"])):
    defs = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name]
    if name == "initialize" and not defs:
        continue
    if len(defs) != 1 or isinstance(defs[0], ast.AsyncFunctionDef):
        sys.exit(f"需要唯一的顶层同步函数 {name}({', '.join(params)})")
    fn = defs[0]
    args = fn.args
    if [a.arg for a in args.posonlyargs + args.args] != params or any(d is None for d in args.kw_defaults):
        sys.exit(f"入口签名应为 {name}({', '.join(params)})")
    if name == "handle_data" and all(isinstance(n, ast.Pass) or (isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant)) or (isinstance(n, ast.Return) and n.value is None) for n in fn.body):
        sys.exit("handle_data 缺少交易逻辑")
`;

function checkPython(code) {
  return new Promise((resolve, reject) => {
    const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const child = execFile(python, ['-I', '-B', '-X', 'utf8', '-c', checkSource], {timeout: 8000, windowsHide: true}, (error, stdout, stderr) => {
      if (error) reject(Error(stderr.trim().slice(0, 240) || '无法完成 Python 语法检查，请检查服务器 Python 环境'));
      else resolve();
    });
    child.stdin.on('error', reject);
    child.stdin.end(code);
  });
}

// 仅检查生成器的原始输出。已发布的策略含内部指纹，仍由原有读取路径解析。
function checkShape(value, spec = schema, path = 'strategy_products') {
  if (spec.$ref) return checkShape(value, schema.$defs.nonBlankString, path);
  const invalid = () => { throw Error(`${path} 不符合 ${PYTHON_CONTRACT}`); };
  if (spec.const !== undefined && value !== spec.const || spec.enum && !spec.enum.includes(value)) invalid();
  if (spec.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
    for (const key of spec.required || []) if (!Object.hasOwn(value, key)) throw Error(`${path} 缺少 ${key}`);
    if (spec.additionalProperties === false) for (const [key, field] of Object.entries(value)) {
      if (!Object.hasOwn(spec.properties, key)) throw Error(`${path} 不支持字段 ${key}`);
      checkShape(field, spec.properties[key], path + '.' + key);
    }
  } else if (spec.type === 'array') {
    if (!Array.isArray(value) || value.length < (spec.minItems || 0)) invalid();
    if (spec.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) invalid();
    value.forEach((item, index) => checkShape(item, spec.items, path + '.' + index));
  } else if (spec.type === 'string') {
    if (typeof value !== 'string' || !value.trim() || spec.pattern && !new RegExp(spec.pattern).test(value)) invalid();
  } else if (spec.type === 'integer' && (!Number.isInteger(value) || value < spec.minimum)) invalid();
}

export async function completePythonProducts(result, repair) {
  const accepted = new Map(), hashes = new Set();
  const strategies = result.strategies || [];
  async function collect(products) {
    const errors = [];
    for (const product of products) {
      try {
        checkShape(product);
        const bundle = pythonBundle(product);
        const matched = strategies.find(s => s.id === bundle.id);
        if (matched?.strategy_uniqueness_status === 'duplicate_combination') throw Error('研究策略组合重复');
        if (accepted.has(bundle.id) || hashes.has(bundle.sourceSha256)) throw Error('策略编号或源码重复');
        const unsupported = bundle.requirements?.capabilities?.filter(name => !PYTHON_CAPABILITIES.includes(name));
        if (unsupported?.length) throw Error('运行层未提供 ' + unsupported.join(', '));
        await checkPython(bundle.implementation.code);
        accepted.set(bundle.id, product);
        hashes.add(bundle.sourceSha256);
      } catch (error) {
        errors.push(`${product?.id || '策略成品'} ${error.message}`);
      }
    }
    return errors;
  }

  const initial = Array.isArray(result.strategy_products) ? result.strategy_products : [];
  let errors = Array.isArray(result.strategy_products) ? await collect(initial) : ['strategy_products 必须是数组'];
  const missing = strategies.filter(s => !accepted.has(s.id) && s.factor_link_status === 'linked' && s.strategy_uniqueness_status !== 'duplicate_combination');
  if (errors.length || missing.length) {
    try {
      const response = await repair({ factors: result.factors, strategies: missing, meta: result.meta, errors,
        strategy_products: initial.filter(item => !accepted.has(item?.id)), acceptedIds: [...accepted.keys()] });
      if (Array.isArray(response?.validation)) result.validation.push(...response.validation.map(String));
      if (Array.isArray(response?.strategy_products) && response.strategy_products.length) errors = await collect(response.strategy_products);
    } catch (error) {
      errors.push('Python 策略修复失败，已保留研究资料。' + error.message);
    }
  }
  for (const strategy of strategies) {
    const product = accepted.get(strategy.id);
    strategy.execution_status = product ? 'python_runtime_required' : 'blocked';
    strategy.executable_status = product ? 'ready' : 'blocked';
    strategy.backtest_status = 'not_run';
    strategy.paper_status = 'blocked';
    if (product) strategy.implementation = {...product.implementation, function_name:'handle_data'};
    else if (missing.includes(strategy)) errors.push(`${strategy.id} 缺少合规 Python 成品，已保留研究骨架`);
  }
  result.strategy_products = [...accepted.values()];
  result.validation.push(...errors);
  result.handoff = {target:'mquant-backtest-engine', contractVersion:PYTHON_CONTRACT, required_methods:['handle_data'],
    status:accepted.size ? 'python_runtime_required' : 'blocked'};
  Object.assign(result.execution_readiness, {strategy_status:result.handoff.status, next_step:accepted.size
    ? '确认入池后检查 Python 环境、依赖和历史数据' : '请查看校验结果并补齐 Python 策略'});
  return result;
}
