// Spec 470. Real vault encryption, audited key provider, migrated D1 schema and
// guarded writes. Only the remote key-service transport is replaced in-process.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { keccak256, type Hex } from 'viem';
import { buildMethodAuthorityCaveats, hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { HomePrivateAgentVault } from '../src/private-agent-storage.js';
import { migratedD1 } from './support/d1.js';

const address = (n: number) => ('0x' + String(n).repeat(40)) as Hex;
const hash = (n: number) => ('0x' + String(n).repeat(64)) as Hex;
const owner = address(1), delegate = address(2), factory = address(3), manager = address(4);
const enforcers = { allowedMethods: address(5), allowedTargets: address(6), timestamp: address(7) };
const chainId = 31337, host = 'https://kms.example.test';
const service = {
  CHAIN_ID: String(chainId), DELEGATION_MANAGER: manager, ALLOWED_METHODS_ENFORCER: enforcers.allowedMethods,
  ALLOWED_TARGETS_ENFORCER: enforcers.allowedTargets, TIMESTAMP_ENFORCER: enforcers.timestamp,
  A2A_KMS_BACKEND: 'agentic-kms', ESTATE_ID: 'test-estate', AKCS_TENANT_ID: 'test-estate',
  AKCS_BASE_URL: host, AKCS_TOKEN: 'disposable-test-token', AKCS_ACCEPTED_PROTECTION_LEVELS: 'CVM_WRAPPED,CVM_DERIVED',
  DEMO_VAULT_PROVISION_ENABLED: 'true', DEMO_VAULT_PROVISION_SKIP_PROOF: 'false',
};
const planFor = (agent: Hex) => ({
  plan: { chainId, address: agent, factory, factoryCalldata: '0x010203', initializationDigest: keccak256('0x010203') },
  subject: hash(3), method: 'email', custody: { hash: 'a1'.repeat(32), rotation: 0, signer: address(8) },
});
const enrollment = planFor(owner), planId = accountDigest(enrollment);
const grantFor = () => {
  const created = Math.floor(Date.now() / 1000), expires = created + 900, salt = hash(9);
  const grant = hashDelegation({
    delegator: owner, delegate, salt: BigInt(salt), signature: '0x', authority: ROOT_AUTHORITY,
    caveats: buildMethodAuthorityCaveats({ enforcers, target: owner, method: 'agent.profile.displayName.read',
      window: { validAfter: created, validUntil: expires - 1 } }),
  }, chainId, manager);
  return { delegate, grant, created, expires, salt, signature: '0x0102', entitlement: '0x0304', displayName: 'Original name' };
};

function setup(testChain = chainId) {
  const { db, sqlite } = migratedD1();
  const vault = (override = {}) => new HomePrivateAgentVault({} as ExecutionContext, { ...service, DB: db, ...override });
  const keys = new Map<string, string>(), calls: string[] = [];
  const wraps = new Map<string, { keyId: string; aad: string; plaintextDataKey: string }>();
  const state = { failure: false, level: 'CVM_WRAPPED' };
  const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (!url.startsWith(host + '/') || init.redirect !== 'manual' || headers.get('x-akcs-tenant-id') !== service.ESTATE_ID ||
        !headers.has('x-akcs-body-sha256') || !headers.has('idempotency-key')) throw Error('unapproved request');
    const req = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
    calls.push(url.slice(host.length));
    if (state.failure) return Response.json({}, { status: 403 });
    if (url === host + '/v1/keys') {
      if (req.kind !== 'ENVELOPE' || req.algorithm !== 'AES_256_GCM' || req.protectionLevel !== 'CVM_WRAPPED' ||
          req.externalName !== req.purpose.replace(':', '-')) throw Error('unapproved key');
      if (keys.has(req.purpose)) return Response.json({}, { status: 409 });
      const keyId = crypto.randomUUID();
      keys.set(req.purpose, keyId);
      return Response.json({ keyId });
    }
    const aad = JSON.stringify(req.aadContext);
    if (url === host + '/v1/data-keys/generate') {
      const keyId = keys.get(req.purpose);
      if (!keyId || req.aadContext.owner !== 'eip155:' + testChain + ':' + req.purpose.slice('vault-kek:'.length) ||
          !(/^(private-agent:0x[a-f0-9]{64}|vault:content\.artifact\.private-home\.[a-z]+\.[a-f0-9-]{36})$/.test(req.aadContext.resource)) ||
          req.aadContext.classification !== 'secret.high')
        throw Error('bad context');
      const wrappedDataKey = random(), plaintextDataKey = random();
      wraps.set(wrappedDataKey, { keyId, aad, plaintextDataKey });
      return Response.json({ keyId, keyVersion: 1, protectionLevel: state.level, wrappedDataKey, plaintextDataKey });
    }
    if (url === host + '/v1/data-keys/unwrap') {
      const match = wraps.get(req.wrappedDataKey);
      if (match?.aad !== aad || match.keyId !== req.keyId || req.keyVersion !== 1) throw Error('wrong context');
      return Response.json({ plaintextDataKey: match.plaintextDataKey, protectionLevel: state.level });
    }
    throw Error('unknown key operation');
  });
  const rows = () => sqlite.prepare('SELECT * FROM vault_objects').all();
  const audit = () => sqlite.prepare('SELECT * FROM audit_events').all();
  return { vault, sqlite, keys, calls, state, rows, audit };
}
afterEach(() => vi.unstubAllGlobals());

it('keeps plans and approved display names sealed, create-only, scoped and audited across restarts', async t => {
  const f = setup(); t.onTestFinished(() => f.sqlite.close());
  const v = f.vault();
  expect(await v.put(owner, planId, enrollment)).toBe(true);
  expect(await f.vault().read(owner, planId)).toEqual(enrollment);
  expect(await f.vault().read(delegate, planId)).toBeNull();
  expect(await v.put(delegate, planId, enrollment)).toBe(false);
  const other = planFor(delegate);
  expect(await v.put(delegate, accountDigest(other), other)).toBe(true);
  expect([...f.keys.keys()]).toEqual(['vault-kek:' + owner, 'vault-kek:' + delegate]);
  const g = grantFor();
  const outcomes = await Promise.all([v.put(owner, g.grant, g), v.put(owner, g.grant, { ...g, displayName: 'Other name' })]);
  expect(outcomes.filter(Boolean)).toHaveLength(1);
  const saved = outcomes[0] ? g : { ...g, displayName: 'Other name' };
  expect(await f.vault().read(owner, g.grant)).toEqual(saved);
  expect(await v.put(owner, g.grant, saved)).toBe(true);
  expect(await v.put(owner, g.grant, { ...g, displayName: 'Replacement' })).toBe(false);
  expect(await v.put(address(9), g.grant, g)).toBe(false);
  expect(f.rows()).toHaveLength(3);
  expect(f.rows().every(r => r.rev === 0 && r.classification === 'secret.high')).toBe(true);
  const events = f.audit();
  expect(events.map(e => e.action)).toEqual(expect.arrayContaining(['key-custody.envelope.wrap', 'key-custody.envelope.unwrap']));
  const stored = JSON.stringify([f.rows(), events]);
  for (const s of [saved.displayName, enrollment.custody.hash, enrollment.plan.factoryCalldata, service.AKCS_TOKEN])
    expect(stored).not.toContain(s);
  f.sqlite.exec("UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP");
  expect(await v.read(owner, planId)).toBeNull();
  expect(await v.put(owner, planId, enrollment)).toBe(false);
});

it('rejects malformed records, wrong keys, weak levels and unapproved or absent services', async t => {
  const f = setup(); t.onTestFinished(() => f.sqlite.close());
  for (const override of [{ A2A_KMS_BACKEND: 'local-aes' }, { AKCS_TENANT_ID: 'other' }, { AKCS_TOKEN: '' },
    { AKCS_ACCEPTED_PROTECTION_LEVELS: 'CVM_WRAPPED,DEV_LOCAL' }, { DEMO_VAULT_PROVISION_SKIP_PROOF: 'true' }]) {
    expect(await f.vault(override).put(owner, planId, enrollment)).toBe(false);
  }
  const v = f.vault();
  expect(await v.put(owner, hash(1), enrollment)).toBe(false);
  expect(await v.put(owner, planId, { ...enrollment, unreviewed: true })).toBe(false);
  expect(await v.put(owner, planId, { plan: enrollment.plan })).toBe(false);
  expect(f.calls).toEqual([]);
  f.state.failure = true;
  expect(await v.put(owner, planId, enrollment)).toBe(false);
  f.state.failure = false; f.state.level = 'DEV_LOCAL';
  expect(await v.put(owner, planId, enrollment)).toBe(false);
  expect(f.rows()).toHaveLength(0);
  f.state.level = 'CVM_WRAPPED';
  expect(await v.put(owner, planId, enrollment)).toBe(true);
  f.state.failure = true;
  expect(await v.read(owner, planId)).toBeNull();
  f.state.failure = false;
  f.sqlite.exec("UPDATE vault_objects SET ciphertext_b64='AAAA'");
  expect(await v.read(owner, planId)).toBeNull();
  expect(await v.put(owner, planId, enrollment)).toBe(false);
});

it('withholds decrypted records and new writes when the required audit cannot commit', async t => {
  const f = setup(); t.onTestFinished(() => f.sqlite.close());
  const v = f.vault();
  expect(await v.put(owner, planId, enrollment)).toBe(true);
  f.sqlite.exec("CREATE TRIGGER unavailable BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;");
  expect(await v.read(owner, planId)).toBeNull();
  const g = grantFor();
  expect(await v.put(owner, g.grant, g)).toBe(false);
  expect(f.rows()).toHaveLength(1);
});

it('releases exactly the approved text through the real gate, scoped signer, ledger and encrypted private vault', async t => {
  const file = new URL('../../agent-runtime/test/private-agent-storage-fixture.ts', import.meta.url);
  const { settings, fixture, displayName } = await import(/* @vite-ignore */ file.href);
  const ledger = new DatabaseSync(':memory:');
  const f = setup(settings.chainId);
  t.onTestFinished(() => { ledger.close(); f.sqlite.close(); });
  const vault = f.vault({
    CHAIN_ID: String(settings.chainId), DELEGATION_MANAGER: settings.manager,
    ALLOWED_METHODS_ENFORCER: settings.enforcers.allowedMethods,
    ALLOWED_TARGETS_ENFORCER: settings.enforcers.allowedTargets, TIMESTAMP_ENFORCER: settings.enforcers.timestamp,
  });
  const { issue } = fixture(ledger, vault);
  const first = await issue();
  expect(f.rows()).toHaveLength(3);
  expect(f.keys.size).toBe(2);
  expect(await first.member({ action: 'withdraw', grant: first.q.grant })).toEqual({ action: 'withdraw' });
  expect(await first.read()).toBeNull();
  const second = await issue();
  expect(await second.read()).toEqual({ action: 'read', displayName });
  expect(await second.read()).toBeNull();
  expect(f.rows()).toHaveLength(4);
  expect(JSON.stringify([f.rows(), f.audit()])).not.toContain(displayName);
});

const freshRecord = () => ({ id: crypto.randomUUID(), title: 'Private draft', body: 'Confidential text', revision: 0 });
it('keeps each category separate and refuses stale edits, resurrection and missing evidence', async t => {
  const f = setup(); t.onTestFinished(() => f.sqlite.close());
  const vault = f.vault();
  const deadline = Math.floor(Date.now() / 1000) + 800;
  const call = (cmd: Parameters<typeof vault.personal>[3]) => vault.personal(owner, planId, deadline, cmd);
  const record = freshRecord();
  const save = { action: 'save', kind: 'note', record } as const;
  expect(await call(save)).toBeNull();
  expect(await vault.put(owner, planId, enrollment)).toBe(true);
  expect(await vault.personal(owner, planId, deadline - 900, save)).toBeNull();
  expect(await vault.personal(delegate, planId, deadline, save)).toBeNull();
  expect(await call({ ...save, kind: '../profile' } as never)).toBeNull();
  expect(await call({ ...save, owner } as never)).toBeNull();
  const generations = ['profile','contact','note','task','memory','playbook','credential','setting'] as const;
  for (const kind of generations) {
    const created = await call({ ...save, kind });
    expect(created).toEqual({ ...save, kind, record: { ...record, revision: 1 } });
    expect(await call({ action: 'list', kind })).toEqual({ action: 'list', kind, records: [
      { id: record.id, title: record.title, revision: 1 },
    ] });
    if (kind === 'profile' || kind === 'setting') expect(await call({ ...save, kind, record: freshRecord() })).toBeNull();
  }
  const material = JSON.stringify([f.rows(), f.audit()]);
  expect(material).not.toContain(record.body);
  expect(material).not.toContain(record.title);
  expect(await call(save)).toBeNull();
  const edit = { ...record, revision: 1, body: '🪴'.repeat(8192) };
  expect(await call({ ...save, record: { ...edit, body: edit.body + 'a' } })).toBeNull();
  const results = await Promise.all([call({ ...save, record: edit }), call({ ...save, record: { ...edit, title: 'Other' } })]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const current = await call({ action: 'get', kind: 'note', id: record.id });
  expect(current).toMatchObject({ record: { revision: 2, body: edit.body } });
  const remove = { action: 'remove', kind: 'note', id: record.id, revision: 1 } as const;
  expect(await call(remove)).toBeNull();
  expect(await call({ ...remove, revision: 2 })).toEqual({ action: 'remove', kind: 'note', id: record.id });
  expect(await call({ ...remove, revision: 2 })).toBeNull();
  expect(await call(save)).toBeNull();
  expect(await call({ action: 'get', kind: 'note', id: record.id })).toBeNull();
  expect(await call({ action: 'list', kind: 'note' })).toEqual({ action: 'list', kind: 'note', records: [] });
  expect(await call({ action: 'get', kind: 'memory', id: record.id })).toMatchObject({ record: { revision: 1 } });
  f.sqlite.exec("UPDATE vault_objects SET rev=rev+1 WHERE resource LIKE 'vault:content.artifact.private-home.memory.%'");
  expect(await call({ action: 'list', kind: 'memory' })).toBeNull();
  expect(await call({ ...save, kind: 'memory', record: { ...record, revision: 2 } })).toBeNull();
});

it('limits simultaneous creates to the last free slot and releases a slot after a guarded deletion', async t => {
  const f = setup(); t.onTestFinished(() => f.sqlite.close());
  const vault = f.vault();
  const deadline = Math.floor(Date.now() / 1000) + 800;
  const save = (record = freshRecord()) => vault.personal(owner, planId, deadline, { action: 'save', kind: 'note', record });
  expect(await vault.put(owner, planId, enrollment)).toBe(true);
  const created = await Promise.all(Array.from({ length: 51 }, () => save()));
  expect(created.filter(Boolean)).toHaveLength(50);
  const list = await vault.personal(owner, planId, deadline, { action: 'list', kind: 'note' });
  if (list?.action !== 'list') throw Error('missing private list');
  expect(list.records).toHaveLength(50);
  expect(await save()).toBeNull();
  const { id } = list.records[0]!;
  expect(await vault.personal(owner, planId, deadline, { action: 'remove', kind: 'note', id, revision: 1 })).toBeTruthy();
  expect(await save()).toBeTruthy();
});

it('permits only the same enrolled agent to read a deployed archive through the separate path', async t => {
  const file = new URL('../../agent-runtime/test/private-agent-storage-fixture.ts', import.meta.url);
  const { settings, fixture } = await import(/* @vite-ignore */ file.href);
  const ledger = new DatabaseSync(':memory:');
  const f = setup(settings.chainId);
  t.onTestFinished(() => { ledger.close(); f.sqlite.close(); });
  const vault = f.vault({ CHAIN_ID: String(settings.chainId) });
  const { gate, open, state, owner: other, actor } = fixture(ledger, vault);
  const self = await open(actor), unrelated = await open(other);
  const record = freshRecord();
  const save = { action: 'save', kind: 'credential', record };
  const get = { action: 'get', kind: 'credential', id: record.id };
  const archived = { iss: settings.issuer, chainId: settings.chainId, agent: actor, command: get };
  expect(await self(save)).toMatchObject({ record: { revision: 1 } });
  expect(await unrelated(get)).toBeNull();
  expect(await gate.archive(archived)).toBeNull();
  expect(await self(get)).toMatchObject({ record: { body: record.body } });
  state.deployed = true;
  expect(await self(get)).toBeNull();
  expect(await gate.archive(archived)).toEqual({ action: 'get', kind: 'credential', record: { ...record, revision: 1 } });
  expect(await gate.archive({ ...archived, agent: other })).toBeNull();
  expect(await gate.archive({ ...archived, command: save })).toBeNull();
  expect(await gate.archive({ ...archived, session: hash(9) })).toBeNull();
  expect(await gate.archive({ ...archived, chainId: 1 })).toBeNull();
  ledger.exec('UPDATE private_agent_pins SET frozen=1');
  expect(await gate.archive(archived)).toBeNull();
});
