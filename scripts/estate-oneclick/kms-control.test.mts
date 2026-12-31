import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estateProvisionRequest, provisionEstate, type ProvisionRequest } from './kms-control.mts';
import { commands } from './kms.mts';
import { loadTown } from './town.mts';

const kms = loadTown('faithchain').kms;
const LABEL = 'estate-' + 'a'.repeat(32);
const uuid = (n: number) => `01a2c86b-5e7a-7a71-9d92-${String(n).padStart(12, '0')}`;
const answerFor = (req: ProvisionRequest, patch: (j: any) => void = () => {}) => {
  const j: any = { tenantId: req.tenantId, name: req.name, exists: true, made: { tenant: true, callers: req.callers.map((c) => c.subject), keys: req.keys.map((k) => k.name) },
    keys: req.keys.map((k, i) => ({ keyId: uuid(i), name: k.name, purpose: k.purpose, algorithm: k.algorithm, state: 'ACTIVE' })),
    tokens: req.tokens.map((t) => ({ subject: t.subject, token: 'aaa.bbb.ccc' })) };
  patch(j);
  return (async () => new Response(JSON.stringify(j), { status: 200 })) as unknown as typeof fetch;
};

test('the request asks for exactly what the operator path binds and makes', () => {
  const r = estateProvisionRequest(kms, 'e1', LABEL, { approver: true, tokens: ['e1-vault', 'e1-runtime'] });
  const c = commands(kms, 'e1', 'e1', LABEL);
  // Every right asked for here appears, word for word, in the operator command that binds the same caller.
  const cli: Record<string, string> = { 'e1-vault': c.bindVault, 'e1-runtime': c.bindRuntime, 'e1-home': c.bindHome, 'e1-issuer': c.bindIssuer, 'e1-issuance-approver': c.bindApprover };
  for (const caller of r.callers) {
    const cmd = cli[caller.subject];
    assert.ok(cmd.includes(`--subject ${caller.subject} `), caller.subject);
    if (caller.profile) assert.ok(cmd.includes(`--profile ${caller.profile}`));
    for (const [flag, v] of [['--operations', caller.operations], ['--purposes', caller.purposes], ['--audiences', caller.audiences], ['--protection-levels', caller.protectionLevels], ['--signing-purposes', caller.signingPurposes]] as const)
      if (v) assert.ok(cmd.includes(`${flag} ${v}`), `${caller.subject} ${flag}`);
  }
  assert.deepEqual(r.keys.map((k) => k.name), ['e1-relay', 'e1-interactions-session', 'e1-home-gate', 'e1-issuer-vc-jose', 'e1-issuer-sd-jwt', 'e1-issuance-approver']);
  assert.ok(c.createIssuerKeys.includes(`--name ${r.keys[3].name} --kind SIGNING --algorithm P256 --purpose ${r.keys[3].purpose}`));
  assert.ok(c.createApproverKey.includes(`--name ${r.keys[5].name} --kind SIGNING --purpose ${r.keys[5].purpose}`));
  assert.deepEqual(r.tokens, [{ subject: 'e1-vault', ttlSecs: kms.tokenTtlSecs }, { subject: 'e1-runtime', ttlSecs: kms.tokenTtlSecs }]);
  assert.equal(estateProvisionRequest(kms, 'e1', LABEL).callers.length, 4, 'no approver unless asked');
});

test('only an estate request\'s own label makes a tenant; a token is only for this estate\'s callers', () => {
  assert.throws(() => estateProvisionRequest(kms, 'e1', 'faithnet/e1'), /request's label/);
  assert.throws(() => estateProvisionRequest(kms, 'E1', LABEL), /estate id/);
  assert.throws(() => estateProvisionRequest(kms, 'e1', LABEL, { tokens: ['e2-vault'] }), /not one of this estate/);
});

test('the answer is checked against the request', async () => {
  const req = estateProvisionRequest(kms, 'e1', LABEL, { tokens: ['e1-vault'] });
  const api = (f: typeof fetch) => ({ url: 'https://control.example', operatorToken: 'OPERATOR.SECRET.TOKEN', fetch: f });
  const ok = await provisionEstate(api(answerFor(req)), req);
  assert.equal(ok.keys['e1-relay'], uuid(0));
  assert.equal(ok.tokens['e1-vault'], 'aaa.bbb.ccc');
  assert.deepEqual(ok.made.keys, req.keys.map((k) => k.name));
  await assert.rejects(provisionEstate(api(answerFor(req, (j) => { j.name = 'estate-' + 'b'.repeat(32); })), req), /different tenant/);
  await assert.rejects(provisionEstate(api(answerFor(req, (j) => { j.keys[0].purpose = 'home-gate'; })), req), /e1-relay as asked/);
  await assert.rejects(provisionEstate(api(answerFor(req, (j) => { j.keys.pop(); })), req), /as asked/);
  await assert.rejects(provisionEstate(api(answerFor(req, (j) => { j.keys[1].keyId = j.keys[0].keyId; })), req), /two names with one key/);
  await assert.rejects(provisionEstate(api(answerFor(req, (j) => { j.tokens = []; })), req), /no token for e1-vault/);
  const refused = (async () => new Response(JSON.stringify({ error: { code: 'IDEMPOTENCY_CONFLICT', message: 'OPERATOR.SECRET.TOKEN' } }), { status: 409 })) as unknown as typeof fetch;
  await assert.rejects(provisionEstate(api(refused), req), (e: Error) => /HTTP 409 IDEMPOTENCY_CONFLICT/.test(e.message) && !/SECRET/.test(e.message));
  await assert.rejects(provisionEstate({ ...api(answerFor(req)), url: 'http://control.example' }, req), /https origin/);
});

test('with a control plane, status and tokens come from it in the shape kms.mts reads', async () => {
  const { controlStatus, controlMint, controlOf } = await import('./kms-control-sync.mts');
  const { provisionEstateSync } = await import('./kms-control.mts');
  assert.equal(controlOf({}), null, 'no control plane unless the operator names one');
  assert.throws(() => controlOf({ AKCS_CONTROL_URL: 'http://x', AKCS_CONTROL_DIR: '/nowhere' }), /https origin/);
  const c = { url: 'https://control.example', dir: '/nowhere' };
  const tenant = { tenantId: 'e1', exists: true, name: LABEL,
    callers: [{ callerId: uuid(90), subject: 'e1-runtime', status: 'ACTIVE', signingPurposes: ['EIP712'] }, { callerId: uuid(91), subject: 'e1-issuer', status: 'ACTIVE', signingPurposes: ['ES256_STATUS_SHA256'] }, { callerId: uuid(92), subject: 'e1-old', status: 'DISABLED', signingPurposes: [] }],
    keys: [{ keyId: uuid(1), name: 'e1-relay' }, { keyId: uuid(2), name: 'vault-kek-0xabc' }] };
  const sent: string[] = [];
  const send = ((_c: unknown, method: string, path: string, body?: any) => { sent.push(`${method} ${path}`);
    return method === 'GET' ? { status: 200, json: tenant } : { status: 200, json: { ...tenant, tokens: (body.tokens ?? []).map((t: any) => ({ subject: t.subject, token: 'aaa.bbb.ccc' })) } }; }) as any;
  const st = controlStatus(c, 'e1', ['e1-relay', 'e1-home-gate'], send);
  assert.deepEqual(st, { tenant: true, label: LABEL, callers: ['e1-runtime', 'e1-issuer'], keys: { 'e1-relay': uuid(1) }, issuerPurposes: ['ES256_STATUS_SHA256'], approverPurposes: null, runtime: { callerId: uuid(90), signingPurposes: ['EIP712'] } });
  assert.equal(controlStatus(c, 'e1', [], (() => ({ status: 200, json: { tenantId: 'e1', exists: false, callers: [], keys: [] } })) as any).tenant, false);
  assert.throws(() => controlStatus(c, 'e1', [], (() => ({ status: 403, json: {} })) as any), /did not report e1: HTTP 403/);
  assert.equal(controlMint(c, 'e1', 'e1-runtime', 600, send), 'aaa.bbb.ccc');
  assert.deepEqual(sent.slice(-2), ['GET /control/v1/tenants/e1', 'POST /control/v1/provision']);
  assert.throws(() => controlMint(c, 'e1', 'e1-runtime', 600, (() => ({ status: 200, json: { exists: true, name: LABEL, tokens: [] } })) as any), /no token for e1-runtime/);
  const req = estateProvisionRequest(kms, 'e1', LABEL);
  assert.throws(() => provisionEstateSync(c, req, (() => ({ status: 409, json: { error: { code: 'IDEMPOTENCY_CONFLICT' } } })) as any), /HTTP 409 IDEMPOTENCY_CONFLICT/);
});
