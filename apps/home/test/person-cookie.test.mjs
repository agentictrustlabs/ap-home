import test from 'node:test';
import assert from 'node:assert/strict';
import { scopePersonCookie } from '../src/lib/person-cookie.mjs';

test('passes session only to the broker, explicit setup and scoped person A2A', async () => {
  const base = '/a2a/interactions/0x' + 'aa'.repeat(20) + '/';
  const selected = { 'x-home-private': 'reserved-v1' };
  const request = (path, headers = {}, method = 'POST') => scopePersonCookie(new Request('https://home.example' + path, {
    method, headers: { cookie: 'regular=one; __Host-ap-private=secret', ...headers },
    body: method === 'POST' ? '{"recordType":"impact-profile"}' : null,
  }));
  for (const path of ['/wallet-agent/agent','/wallet-issuer/configuration','/a2a/mcp/x','/mcp-bind/bind',base+'other',base+'ask.begin',base+'ask.consume',base+'ask.stage',base+'ask.current',base+'person.ask.x',base+'profile.open.other']) {
    assert.equal(request(path,selected).headers.get('cookie'),'regular=one');
  }
  assert.equal(request(base+'record.put').headers.get('cookie'),'regular=one');
  assert.equal(request(base+'profile.open').headers.get('cookie'),'regular=one');
  assert.equal(request(base+'profile.open',selected,'GET').headers.get('cookie'),'regular=one');
  for (const op of ['member.check','member.prepare','member.issue']) {
    assert.equal(request(base+op,selected).headers.get('cookie'),'__Host-ap-private=secret');
    assert.equal(request(base+op).headers.get('cookie'),'regular=one');
    assert.equal(request(base+op,selected,'GET').headers.get('cookie'),'regular=one');
    assert.equal(request(base+op+'.extra',selected).headers.get('cookie'),'regular=one');
  }
  assert.equal(request(base+'member.revoke',selected).headers.get('cookie'),'regular=one');
  for (const op of ['enroll.begin','enroll.current','enroll.store'])
    assert.equal(request(base+op,selected).headers.get('cookie'),'regular=one');
  for (const op of ['profile.status','profile.open','profile.prepare','profile.disable','profile.enable','record.put','record.get','personal.record','personal.grant','person.ask','person.confirm']) {
    const r=request(base+op,selected);
    assert.equal(r.headers.get('cookie'),'__Host-ap-private=secret');
    assert.equal(await r.text(),'{"recordType":"impact-profile"}');
  }
  for (const path of ['/', '/settings', '/profile']) {
    assert.equal(request(path,{},'GET').headers.get('cookie'),'regular=one; __Host-ap-private=present');
  }
  assert.match(request('/connect/private-agent').headers.get('cookie'),/secret/);
  for (const op of ['email/start','email/verify','passkey','siwe']) {
    assert.match(request('/connect/'+op,{'x-home-setup':'deploy-v1'}).headers.get('cookie'),/secret/);
    assert.doesNotMatch(request('/connect/'+op).headers.get('cookie'),/secret/);
  }
  assert.match(request('/connect/nonce',{'x-home-setup':'deploy-v1'},'GET').headers.get('cookie'),/secret/);
});
