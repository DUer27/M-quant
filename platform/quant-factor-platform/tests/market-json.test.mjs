import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { sendMarketJson } from '../market-json.mjs';

const stock = { code: '000001', name: '示例股票', day: [{ d: '2026-12-11', c: 10.12 }] };
const full = { symbols: Array(100).fill(stock) };
const small = { symbols: [stock] };

async function fixture(t) {
  const server = createServer((req, res) => {
    sendMarketJson(req, res, req.url === '/small' ? small : full);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return async (encoding, path = '/') => {
    const headers = encoding == null ? {} : { 'Accept-Encoding': encoding };
    const req = get({ host: '127.0.0.1', port: server.address().port, path, headers, agent: false });
    const [res] = await once(req, 'response');
    const parts = [];
    for await (const part of res) parts.push(part);
    const raw = Buffer.concat(parts);
    const gzip = res.headers['content-encoding'] === 'gzip';
    assert.equal(res.headers.vary, 'Accept-Encoding');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    if (res.statusCode === 200) assert.equal(+res.headers['content-length'], raw.length);
    return { status: res.statusCode, gzip, size: raw.length, data: JSON.parse(gzip ? gunzipSync(raw) : raw) };
  };
}

test('large UTF-8 market JSON negotiates gzip and preserves every field', async t => {
  const request = await fixture(t);
  for (const encoding of ['gzip, deflate, br', 'br, GZip ; Q=0.4', '*;q=0.7', 'gzip, *;q=0']) {
    const result = await request(encoding);
    assert.equal(result.status, 200);
    assert.equal(result.gzip, true, encoding);
    assert.ok(result.size < Buffer.byteLength(JSON.stringify(full)));
    assert.deepEqual(result.data, full);
  }
});

test('non-gzip clients, q=0 and explicit identity preference keep the plain JSON', async t => {
  const request = await fixture(t);
  for (const encoding of [undefined, '', 'br', 'xgzip', 'gzip;q=0, *', 'gzip;q=0.000', 'gzip;q=0.5, identity']) {
    const result = await request(encoding);
    assert.equal(result.status, 200);
    assert.equal(result.gzip, false, encoding);
    assert.deepEqual(result.data, full);
  }
});

test('small responses normally skip compression and honor explicit identity exclusions', async t => {
  const request = await fixture(t);
  const plain = await request('gzip', '/small');
  assert.equal(plain.gzip, false);
  assert.deepEqual(plain.data, small);
  const compressed = await request('gzip, identity;q=0', '/small');
  assert.equal(compressed.gzip, true);
  assert.deepEqual(compressed.data, small);
  const refused = await request('gzip;q=0, identity;q=0');
  assert.equal(refused.status, 406);
  assert.match(refused.data.error, /gzip/);
});
