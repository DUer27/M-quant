import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { makeProductResult } from './quant-engineer-product-fixture.mjs';
import { ASSEMBLED_EXECUTION_PROMPT } from '../../backtest/assembled-contract.mjs';

// 使用实际服务端生成/规范化函数，仅替换外部模型网络响应；不读取真实密钥。
export function createGeneratorFixture(options = {}) {
  const source = readFileSync(new URL('../../server.mjs', import.meta.url), 'utf8');
  const constantStart = source.indexOf('const quantEngineerMarket =');
  const constantEnd = source.indexOf('const capitalFactorResultsPath', constantStart);
  const functionStart = source.indexOf('function quantEngineerValueText(');
  const functionEnd = source.indexOf('\nasync function handleApi(', functionStart);
  if ([constantStart, constantEnd, functionStart, functionEnd].some(index => index < 0)) throw Error('找不到实际生成函数边界，请检查服务端生成器位置');
  const controls = { configured: true, reply: makeProductResult(), providerStatus: 200, transportError: null, duplicate: false, ...options };
  const requests = [];
  const fixtureRequest = (target, respond) => {
    const request = new EventEmitter(); let body = '';
    request.write = chunk => { body += chunk; };
    request.end = () => {
      requests.push({ url: `${target.protocol}//${target.hostname}${target.port ? ':' + target.port : ''}${target.path}`, body: JSON.parse(body) });
      queueMicrotask(() => {
        if (controls.transportError) { request.emit('error', controls.transportError); return; }
        const response = new EventEmitter(); response.statusCode = controls.providerStatus;
        respond(response);
        const content = controls.providerStatus >= 400 ? { error: { message: 'fixture_provider_failure' } } : { choices: [{ message: { content: JSON.stringify(controls.reply) } }] };
        response.emit('data', Buffer.from(JSON.stringify(content))); response.emit('end');
      });
    };
    return request;
  };
  const context = vm.createContext({
    ASSEMBLED_EXECUTION_PROMPT,
    quantEngineerSkillText: readFileSync(new URL('../../../../skills/mquant-quant-engineer-v0/SKILL.md', import.meta.url), 'utf8'),
    createHash, randomUUID, AbortSignal, URL, Buffer, httpRequest: fixtureRequest, httpsRequest: fixtureRequest,
    quantEngineerJobs: new Map(),
    console: { error() {} },
    quantEngineerApiKey: 'fixture-key-not-real',
    quantEngineerApiBaseUrl: 'https://fixture.invalid/v1',
    quantEngineerApiConfigured: controls.configured,
    quantEngineerApiProtocol: 'chat-completions',
    quantEngineerApiTimeoutMs: 1000,
    quantEngineerModel: 'fixture-model',
    quantEngineerDb: {
      hasAnalysisHash: () => controls.duplicate,
      getDocument: id => options.database?.getDocument(id),
      saveAnalysis: input => {
        if (!options.database) throw Error('后台保存测试需要隔离数据库');
        return options.database.saveAnalysis(input);
      },
    },
    fetch: async (url, request) => {
      requests.push({ url, body: JSON.parse(request.body) });
      if (controls.transportError) throw controls.transportError;
      return {
        ok: controls.providerStatus >= 200 && controls.providerStatus < 300,
        status: controls.providerStatus,
        json: async () => controls.providerStatus >= 400
          ? { error: { message: 'fixture_provider_failure' } }
          : { choices: [{ message: { content: JSON.stringify(controls.reply) } }] },
      };
    },
  });
  new vm.Script(source.slice(constantStart, constantEnd) + source.slice(functionStart, functionEnd) + '\nglobalThis.fixtureAnalyze = analyzeWithQuantEngineerApi; globalThis.fixtureStartJob = startQuantEngineerJob; globalThis.fixtureGetJob = id => quantEngineerJobView(quantEngineerJobs.get(id));').runInContext(context);
  return {
    controls, requests,
    analyze: async payload => JSON.parse(JSON.stringify(await context.fixtureAnalyze(payload))),
    startJob: payload => { const job = context.fixtureStartJob(payload); return { jobId: job.id, status: job.status }; },
    getJob: id => JSON.parse(JSON.stringify(context.fixtureGetJob(id))),
  };
}
