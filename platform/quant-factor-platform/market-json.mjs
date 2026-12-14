import { gzip } from 'node:zlib';

const MIN_GZIP_BYTES = 2048;

function encodingPreferences(header = '') {
  const weights = new Map();
  for (const entry of header.toLowerCase().split(',')) {
    const [name, ...params] = entry.trim().split(';');
    const quality = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params.join(';').trim());
    weights.set(name.trim(), params.length ? Number(quality?.[1] ?? 0) : 1);
  }
  // An explicit gzip exclusion takes precedence over a matching wildcard.
  const gzipWeight = weights.get('gzip') ?? weights.get('*') ?? 0;
  const identity = weights.get('identity') ?? (weights.get('*') === 0 ? 0 : undefined);
  return { useGzip: gzipWeight > 0 && gzipWeight >= (identity ?? 0), identityAllowed: identity !== 0 };
}

// Only successful read-only market payloads use this path. The API's auth,
// validation and error responses stay with their original handlers.
export function sendMarketJson(req, res, data) {
  const { useGzip, identityAllowed } = encodingPreferences(req.headers['accept-encoding']);
  const headers = {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    Vary: 'Accept-Encoding',
  };
  if (!useGzip && !identityAllowed) {
    res.writeHead(406, headers);
    res.end(JSON.stringify({ error: '行情接口支持 gzip 或未压缩的 JSON' }));
    return;
  }

  const body = Buffer.from(JSON.stringify(data));
  function send(payload, compressed = false) {
    if (res.destroyed || res.writableEnded) return;
    if (compressed) headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = payload.length;
    res.writeHead(200, headers);
    res.end(payload);
  }
  if (!useGzip || (body.length < MIN_GZIP_BYTES && identityAllowed)) return send(body);
  gzip(body, { level: 4 }, (error, compressed) => {
    if (error && !identityAllowed) return res.destroy();
    if (error || (identityAllowed && compressed.length >= body.length)) return send(body);
    send(compressed, true);
  });
}
