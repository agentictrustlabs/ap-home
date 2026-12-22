// M10 — observe a real delegated ask at the estate's two independently addressed receivers.
// First use initializes the signed-in persona's pairwise vault record. Do not log a session,
// a subject, a receipt, or a request body in the gate report.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pairwiseSubjectAsk, subjectAskMessage } from '@agenticprimitives/a2a';
import { A2A, HOME, fixture } from './fixture.mts';
import { personaSession } from './lib/home-session.mts';
import { estateForRuntime } from './lib/estate-hosts.mts';
import { STATUS_PATH, statusQuestion } from '../apps/shared/src/pairwise-status.ts';

const { d, runtime } = estateForRuntime(fileURLToPath(new URL('../', import.meta.url)), A2A);
const home = new URL(HOME).origin;
const edge = d.hosts?.edge ?? 'https://edge.' + d.zone;
assert.equal(home, 'https://' + (d.homeHost ?? d.zone));
assert.notEqual(home, edge);
const endpoint = runtime + '/session/pairwise-status';
const post = (url: string, headers: Record<string,string>, body?: string) =>
  fetch(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(60_000) });
assert.equal((await post(endpoint, {})).status, 403, 'a request without CSRF must be refused');
const csrf = await fetch(runtime + '/auth/csrf', { headers: { origin: home }, redirect: 'error' });
assert.equal(csrf.status, 200, 'the estate must issue an origin-bound CSRF token');
const { token: csrfToken } = await csrf.json() as { token?: string };
assert.ok(csrfToken);
const sessionHeaders = { origin: home, 'x-csrf-token': csrfToken };
assert.equal((await post(endpoint, sessionHeaders)).status, 401, 'the runtime must require its own session');
const token = await personaSession(home, fixture.people.steward);
const response = await post(endpoint, { ...sessionHeaders, authorization: 'Bearer ' + token });
assert.equal(response.status, 200, 'pairwise exchange failed');
const answer = await response.json() as { origins: string[]; receipts: string[] };
assert.deepEqual(Object.keys(answer).sort(), ['origins','receipts']);
assert.deepEqual(answer.origins, [home, edge, home]);
assert.equal(answer.receipts.length, 3);
assert.ok(answer.receipts.every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)));
assert.equal(new Set(answer.receipts).size, 3);
for (const origin of [home, edge]) {
  const hop = 'hop_' + randomBytes(16).toString('hex');
  const message = subjectAskMessage(pairwiseSubjectAsk({
    request: statusQuestion(), asker: { pairwise: 'usr_' + randomBytes(16).toString('base64url'), audience: origin + STATUS_PATH },
    correlation: { operationId: hop, runRef: hop, stepRef: 'hop', intentDigest: '0x' + randomBytes(32).toString('hex') },
  }));
  const wire = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message } });
  const check = (body: string) => post(origin + STATUS_PATH, { 'content-type': 'application/json' }, body);
  assert.equal((await check(wire)).status, 200, 'valid control must be accepted');
  assert.equal((await check(wire.replace(origin, origin === home ? edge : home))).status, 400, 'wrong audience');
  assert.equal((await check(wire.replace('"args":{}', '"args":{"user":"should-be-refused"}'))).status, 400, 'oversharing');
}
console.log('✓ verify-aims-pairwise', d.id, '· Home → edge → Home, three fresh subjects and hop IDs, two receivers reject the wrong audience and extra identity');
