import test from 'node:test';
import assert from 'node:assert/strict';
import {isLocalServiceProbe} from '../local-service-probe.mjs';
test('only loopback GET on the exact health endpoint qualifies as a session-free watchdog probe',()=>{
  for(const remoteAddress of ['127.0.0.1','::1','::ffff:127.0.0.1'])assert.equal(isLocalServiceProbe({method:'GET',socket:{remoteAddress}},'/market-data-api/service/health'),true);
});
test('watchdog allowance does not expose any paper, data, auth or research endpoint',()=>{
  for(const path of ['/paper/','/paper/api/desk/state','/market-center/api/status','/market-data-api/intraday/summary','/quant-engineer-api/overview','/auth/login','/market-data-api/service/health/'])assert.equal(isLocalServiceProbe({method:'GET',socket:{remoteAddress:'127.0.0.1'}},path),false);
});
test('forwarded headers, absent sockets, remote clients and write methods never bypass the login gate',()=>{
  for(const request of [{method:'POST',socket:{remoteAddress:'127.0.0.1'}},{method:'GET'},{method:'GET',socket:{remoteAddress:'192.0.2.1'},headers:{'x-forwarded-for':'127.0.0.1'}},{method:'GET',socket:{remoteAddress:'127.0.0.2'}}])assert.equal(isLocalServiceProbe(request,'/market-data-api/service/health'),false);
});
