import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function open(protocol, hash = '') {
  const script = html.match(/<script\s+data-local-entry-redirect>([\s\S]*?)<\/script>/);
  assert.ok(script, 'local HTML entry needs an early non-module redirect');
  const calls = [];
  runInNewContext(script[1], { window: { location: { protocol, hash, replace: (url) => calls.push(url) } } });
  return calls;
}

test('double-clicked local HTML opens the actual local service and preserves its selected view', () => {
  assert.deepEqual(open('file:', '#factor-activity'), ['http://127.0.0.1:5555/#factor-activity']);
  assert.deepEqual(open('file:'), ['http://127.0.0.1:5555/']);
  assert.ok(html.indexOf('data-local-entry-redirect') < html.indexOf('href="/assets/'));
});

test('HTTP and HTTPS entries stay on their current server without redirect loops', () => {
  assert.deepEqual(open('http:', '#data-collection'), []);
  assert.deepEqual(open('https:', '#factor-activity'), []);
});
