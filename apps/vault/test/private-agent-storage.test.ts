// Spec 470. Real vault encryption, audited key provider, migrated D1 schema and
// guarded writes. Only the remote key-service transport is replaced in-process.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { decodeFunctionData, keccak256, parseAbi, recoverMessageAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { buildVaultKeyAuthorization, buildVaultKeyVerifier, resolvePersonVault, verifyAndStoreBinding } from '../src/vault-key.js';
import { akcsVaultKeyRef, selectVaultKeyProvider } from '@agenticprimitives/key-custody';
import { enrolled } from '@ap-home/shared/private-agent';
import { privateSignInHomes } from '@ap-home/shared/private-agent';
import { personProfileDigest, personProfileTerms, reservedAuthorization, reservedHolder, reservedTerms, type PersonProfileRequest } from '@ap-home/shared/person-access';
import { checkedPersonProfileReply, personProfileCommand } from '@ap-home/shared/person-profile';
import { createDemoVault } from '../src/vault.js';
import { agenticKmsConfig } from '../src/akcs.js';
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

function setup(testChain = chainId, tenant = service.ESTATE_ID) {
  const { db, sqlite } = migratedD1();
  const vault = (override = {}) => new HomePrivateAgentVault({} as ExecutionContext, { ...service, AKCS_TENANT_ID: tenant, ESTATE_ID: tenant, DB: db, ...override });
  const keys = new Map<string, string>(), calls: string[] = [];
  const wraps = new Map<string, { keyId: string; aad: string; plaintextDataKey: string }>();
  const state = { failure: false, level: 'CVM_WRAPPED' };
  const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (!url.startsWith(host + '/') || init.redirect !== 'manual' || headers.get('x-akcs-tenant-id') !== tenant ||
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
      const address = req.purpose.slice('vault-kek:'.length);
      const privateStorage = req.aadContext.owner === 'eip155:' + testChain + ':' + address &&
        /^(private-agent:0x[a-f0-9]{64}|vault:content\.artifact\.private-home\.[a-z]+\.[a-f0-9-]{36}|vault:content\.artifact\.private-app\.[a-z-]+\.[a-z-]+\/[A-Za-z0-9_.~/-]+)$/.test(req.aadContext.resource) &&
        req.aadContext.classification === 'secret.high';
      const contact = tenant === 'ap1-estate' && req.aadContext.owner === address &&
        ['vault:impact-profile','vault:archetype.assignment'].includes(req.aadContext.resource) && req.aadContext.classification === 'internal';
      if (!keyId || (!privateStorage && !contact)) throw Error('bad context');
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
  return { db, vault, sqlite, keys, calls, state, rows, audit };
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

const contactRead = { op: 'record.get', recordType: 'impact-profile' } as const;
const nextContact = (revision = 0) => ({ ...contactRead, op: 'record.put', revision,
  record: { v: 1, contact: { firstName: 'Jules', about: 'New bio' } } } as const);
const profileResource = personProfileTerms.resource;

async function profileFixture(t: { onTestFinished(fn: () => void): void }, method: 'email' | 'google' = 'email') {
  const file = new URL('../../agent-runtime/test/private-agent-storage-fixture.ts', import.meta.url);
  const { settings, fixture } = await import(/* @vite-ignore */ file.href);
  const ledger = new DatabaseSync(':memory:'), tenant = 'ap1-estate';
  const f = setup(settings.chainId, tenant);
  t.onTestFinished(() => { ledger.close(); f.sqlite.close(); });
  const checks = { deny: false, deployed: false, onState: undefined as (() => void) | undefined };
  const verify = vi.fn(async (proof: { purpose: string; digest: Hex }) =>
    !checks.deny && proof.purpose === 'delegation-grant' && source.service.verify(proof));
  const proofReader = { verify, async state(address: Hex) {
    checks.onState?.();
    return checks.deployed ? 'deployed' : source.service.state(address);
  }};
  const config = { CHAIN_ID: String(settings.chainId), VAULT_KEY_SERVER_DELEGATE: reservedTerms.issuer,
    PRIVATE_AGENT_ACCOUNT: proofReader };
  const vault = f.vault(config);
  const source = fixture(ledger, vault);
  const person = await source.person(owner, method);
  const profile = vi.spyOn(vault, 'profile');
  expect(await person.interact(contactRead)).toBeNull();
  expect(profile).not.toHaveBeenCalled();
  const approved = await person.interact({ op: 'profile.prepare' });
  expect(approved?.op).toBe('profile.prepare');
  expect(await person.interact({ op: 'profile.enable', nonce: approved.grant.nonce, confirm: true }))
    .toEqual({ op: 'profile.enable', enabled: true, expires: approved.grant.expires });
  const get = () => person.interact(contactRead);
  const put = (revision = 0) => person.interact(nextContact(revision));
  const request = (): PersonProfileRequest => profile.mock.calls.at(-1)![0];
  const key = selectVaultKeyProvider({ kmsKeyRef: akcsVaultKeyRef(owner), agenticKms: agenticKmsConfig({
    ...service, AKCS_TENANT_ID: tenant,
  }) });
  // Use the production ordinary Vault adapter as the other side of the envelope test.
  const standard = createDemoVault(f.db, key);
  return { ...f, gate: vault, config, get, put, request, checks, standard, verify, person, source, approved, ledger };
}

// The trusted issuer path verifies the signature before this storage port is
// called. These opaque samples test the private envelope and its bindings only.
async function holderFixture(t: { onTestFinished(fn: () => void): void }) {
  const f = await profileFixture(t);
  expect(await f.get()).toMatchObject({ ok: true });
  const { enrollment, authorization } = f.request();
  const { plan, method } = enrolled.parse(await f.gate.read(owner, enrollment));
  const created = Math.floor(Date.now() / 1000);
  const approval = reservedAuthorization.parse({
    proof: { ...reservedTerms, enrollment, owner, method, controller: null, created, expires: created + 300,
      initializationDigest: plan.initializationDigest, nonce: hash(7), sessionId: authorization.grant.sessionId },
    plan, signature: '0x' + '5a'.repeat(65),
  });
  const holder = reservedHolder.parse({ profile: 'ap1-reserved-estate-holder-v2', owner, enrollment,
    credential: 'protectedHeader.privateEstateMembership.opaqueSignature', id: crypto.randomUUID() });
  return { ...f, approval, holder, otherRef: accountDigest(authorization) };
}

it('seals the reserved Estate Member proof and holder independently of personal documents and survives restart', async t => {
  const f = await holderFixture(t);
  const before = f.rows().length;
  for (const data of [f.approval, f.holder]) {
    const ref = accountDigest(data);
    expect(await f.gate.put(owner, ref, data)).toBe(true);
    const restarted = f.vault(f.config);
    expect(await restarted.put(owner, ref, data)).toBe(true);
    expect(await restarted.read(owner, ref)).toEqual(data);
    expect(await restarted.read(delegate, ref)).toBeNull();
    expect(await restarted.read(owner, hash(4))).toBeNull();
    expect(await restarted.put(delegate, ref, data)).toBe(false);
    expect(await restarted.put(owner, hash(4), data)).toBe(false);
    const row = f.rows().find(r => r.resource === 'private-agent:' + ref);
    expect(row).toMatchObject({ classification: 'secret.high', rev: 0, owner_address: 'eip155:3432073:' + owner });
    expect(JSON.parse(String(row?.crypto_meta))).toMatchObject({ aadFormat: 2, alg: 'A256GCM' });
  }
  expect(f.rows()).toHaveLength(before + 2);
  const persisted = JSON.stringify([f.rows(), f.audit(), f.calls]);
  for (const hidden of [f.holder.credential, f.holder.id, f.approval.signature, f.approval.plan.factoryCalldata,
    f.approval.proof.nonce, f.approval.proof.sessionId]) expect(persisted).not.toContain(hidden);
  expect(await f.gate.personal(owner, f.holder.enrollment, f.approval.proof.expires,
    { action: 'get', kind: 'credential', id: f.holder.id })).toBeNull();
  f.state.failure = true;
  expect(await f.gate.read(owner, accountDigest(f.holder))).toBeNull();
});

it('refuses reserved records with an unrelated owner, enrollment, method, plan, policy or stale proof', async t => {
  const f = await holderFixture(t);
  const { approval, holder } = f, { proof, plan } = approval;
  const before = f.rows().length;
  const otherData = '0xabcdef', otherDigest = keccak256(otherData);
  for (const data of [
    { ...holder, owner: delegate }, { ...holder, enrollment: hash(9) }, { ...holder, enrollment: f.otherRef },
    { ...holder, credential: 'malformed' }, { ...holder, extra: 'unreviewed' },
    { ...approval, proof: { ...proof, owner: delegate } },
    { ...approval, proof: { ...proof, enrollment: hash(9) } },
    { ...approval, proof: { ...proof, enrollment: f.otherRef } },
    { ...approval, proof: { ...proof, method: 'passkey' } },
    { ...approval, proof: { ...proof, policyDigest: hash(7) } },
    { ...approval, proof: { ...proof, created: proof.created - 600, expires: proof.expires - 600 } },
    { ...approval, plan: { ...plan, address: delegate } },
    { ...approval, plan: { ...plan, factory: delegate } },
    { ...approval, plan: { ...plan, factoryCalldata: otherData, initializationDigest: otherDigest },
      proof: { ...proof, initializationDigest: otherDigest } },
  ]) expect(await f.gate.put(owner, accountDigest(data), data)).toBe(false);
  expect(f.rows()).toHaveLength(before);
});

it('a tombstoned enrollment blocks new, replayed and stored member records', async t => {
  const f = await holderFixture(t);
  const records = [f.approval, f.holder];
  for (const data of records) expect(await f.gate.put(owner, accountDigest(data), data)).toBe(true);
  const before = f.rows().length;
  f.sqlite.prepare('UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP WHERE resource=?')
    .run('private-agent:' + f.holder.enrollment);
  for (const data of records) {
    expect(await f.gate.read(owner, accountDigest(data))).toBeNull();
    expect(await f.gate.put(owner, accountDigest(data), data)).toBe(false);
  }
  const other = { ...f.holder, id: crypto.randomUUID() };
  expect(await f.gate.put(owner, accountDigest(other), other)).toBe(false);
  expect(f.rows()).toHaveLength(before);
});

it('does not return a member credential if the enrollment disappears during key unwrap', async t => {
  const f = await holderFixture(t);
  const ref = accountDigest(f.holder);
  expect(await f.gate.put(owner, ref, f.holder)).toBe(true);
  const kms = globalThis.fetch;
  let removed = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const reply = await kms(url, init);
    const request = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
    if (request.aadContext?.resource === 'private-agent:' + f.holder.enrollment) {
      f.sqlite.prepare('UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP WHERE resource=?')
        .run(request.aadContext.resource);
      removed = true;
    }
    return reply;
  });
  expect(await f.gate.read(owner, ref)).toBeNull();
  expect(removed).toBe(true);
});

it.for([
  { estate: 'ap1-estate', chainId: 3432073, iss: 'https://ap1.agenticprimitives.net' },
  { estate: 'ap3-estate', chainId: 3436996, iss: 'https://ap3.agenticprimitives.net' },
  { estate: 'faithnet', chainId: 34348, iss: 'https://www.faithnet.me' },
])('seals Google enrollment only for the exact $estate sign-in scope', async ({ estate, chainId, iss }, t) => {
  const f = setup(chainId, estate);
  t.onTestFinished(() => f.sqlite.close());
  const config = { CHAIN_ID: String(chainId) };
  const v = f.vault(config);
  const custody = { iss: 'https://accounts.google.com', sub: 'synthetic-google-subject', rotation: 0, signer: address(8) };
  const scope = { iss, aud: 'demo-sso', chainId, method: 'google', issuer: custody.iss, sub: custody.sub };
  const pin = { plan: { ...enrollment.plan, chainId }, subject: accountDigest(scope), method: scope.method, custody };
  for (const changes of [
    { custody: enrollment.custody }, { method: 'email' }, { method: 'passkey' }, { method: 'siwe-eoa' },
    { custody: { ...custody, iss: 'https://other.example' } }, { custody: { ...custody, sub: 'another' } },
    { custody: { ...custody, rotation: 1 } }, { custody: { ...custody, email: 'unrequested@example.test' } },
    { subject: accountDigest({ ...scope, chainId: chainId + 1 }) },
    { subject: accountDigest({ ...scope, iss: 'https://other.example' }) },
    { subject: accountDigest({ ...scope, aud: 'other' }) },
  ]) {
    const candidate = { ...pin, ...changes };
    expect(await v.put(owner, accountDigest(candidate), candidate)).toBe(false);
  }
  const absent = { plan: pin.plan, method: pin.method, subject: pin.subject };
  expect(await v.put(owner, accountDigest(absent), absent)).toBe(false);
  const otherEstate = estate === 'ap1-estate' ? 'ap3-estate' : 'ap1-estate';
  const ref = accountDigest(pin);
  for (const tenant of [otherEstate, 'other-estate']) {
    const outside = f.vault({ ...config, ESTATE_ID: tenant, AKCS_TENANT_ID: tenant });
    expect(await outside.put(owner, ref, pin)).toBe(false);
  }
  expect(f.calls).toEqual([]);
  expect(f.rows()).toHaveLength(0);

  expect(await v.put(owner, ref, pin)).toBe(true);
  expect(await f.vault(config).read(owner, ref)).toEqual(pin);
  expect(JSON.stringify([f.rows(), f.audit()])).not.toContain(custody.sub);
  if (estate === 'ap3-estate') {
    // An estate may support sign-in without being approved for reserved membership.
    const holder = reservedHolder.parse({ profile: 'ap1-reserved-estate-holder-v2', owner, enrollment: ref,
      credential: 'protectedHeader.privateEstateMembership.opaqueSignature', id: crypto.randomUUID() });
    expect(await v.put(owner, accountDigest(holder), holder)).toBe(false);
    expect(f.rows()).toHaveLength(1);
  }
});

it('seals the Google subject, verifies the approved grant and preserves the same canonical profile across deployment', async t => {
  const f = await profileFixture(t, 'google');
  const { iss, sub } = f.person.proof;
  const summary = await f.person.act({ action: 'summary' });
  expect(summary).toMatchObject({ action: 'summary', method: 'google', agent: owner, grants: [] });
  expect(await f.person.act({ action: 'delegate', delegate, confirm: true, displayName: 'Jules' })).toBeNull();
  expect(await f.put()).toEqual({ ok: true, revision: 1 });
  const read = await f.get();
  expect(read).toEqual({ ok: true, revision: 1, record: nextContact().record });
  const req = f.request(), { grant } = req.authorization;
  expect(grant).toMatchObject({ method: 'google', controller: null, owner, resource: profileResource });
  expect(f.verify).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'delegation-grant',
    digest: personProfileDigest(grant), wrapper: req.authorization.wrapper }));
  expect(await f.gate.read(delegate, req.enrollment)).toBeNull();
  expect(await f.gate.read(owner, req.enrollment)).toMatchObject({ method: 'google', custody: { iss, sub, rotation: 0 } });
  const again = await f.source.person(owner, 'google');
  expect(await again.interact(contactRead)).toBeNull();
  const ledgerRows = ['pins', 'sessions', 'uses', 'profiles'].map(table =>
    f.ledger.prepare('SELECT * FROM private_agent_' + table).all());
  const persisted = JSON.stringify([f.rows(), f.audit(), ledgerRows, f.calls]);
  const disclosed = JSON.stringify([summary, f.approved, req.authorization, read]);
  for (const hidden of [iss, sub]) {
    expect(persisted).not.toContain(hidden);
    expect(disclosed).not.toContain(hidden);
  }
  f.checks.deny = true;
  expect(await f.get()).toBeNull();
  f.checks.deny = false;
  f.checks.deployed = true;
  expect(await f.get()).toBeNull();
  expect(await f.put(1)).toBeNull();
  expect((await f.standard.read({ owner, resource: profileResource }))?.data).toEqual(nextContact().record);
  expect(f.rows().filter(row => row.owner_address === owner)).toHaveLength(1);
  expect([...f.keys.keys()]).toEqual(['vault-kek:' + owner]);
});

it('keeps the exact canonical contact document accessible after deployment without promoting legacy private records', async t => {
  const f = await profileFixture(t);
  expect(await f.get()).toEqual({ ok: true, revision: 0, record: null });
  const { enrollment, authorization } = f.request();
  expect(f.verify).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'delegation-grant',
    digest: personProfileDigest(authorization.grant), wrapper: authorization.wrapper }));
  const privateDoc = freshRecord();
  expect(await f.gate.personal(owner, enrollment, authorization.grant.expires,
    { action: 'save', kind: 'profile', record: privateDoc })).toMatchObject({ action: 'save' });
  const writes = await Promise.all([f.put(), f.put()]);
  expect(writes.filter(Boolean)).toEqual([{ ok: true, revision: 1 }]);
  expect(await f.put()).toBeNull();
  expect(await f.get()).toEqual({ ok: true, revision: 1, record: nextContact().record });
  f.checks.deployed = true;
  expect(await f.get()).toBeNull();
  expect(await f.put(1)).toBeNull();
  expect(await f.standard.read({ owner, resource: profileResource })).toMatchObject({
    owner, classification: 'internal', data: nextContact().record,
  });
  expect(f.rows().filter(row => row.owner_address === owner)).toHaveLength(1);
  expect(f.rows().filter(row => row.classification === 'secret.high')).toHaveLength(3);
  expect([...f.keys.keys()]).toEqual(['vault-kek:' + owner]);
  expect(await f.gate.personal(owner, enrollment, authorization.grant.expires,
    { action: 'get', kind: 'profile', id: privateDoc.id })).toMatchObject({ record: { body: privateDoc.body } });
  const stored = JSON.stringify([f.rows(), f.audit()]);
  for (const hidden of [authorization.wrapper, 'Jules', 'New bio', privateDoc.body]) expect(stored).not.toContain(hidden);
});

it('projects known fields only and preserves existing attestations, extensions and revisions', async t => {
  const f = await profileFixture(t);
  const keep = { attestations: { accepted: { signature: 'secret evidence' } }, other: { schema: 2 } };
  const prior = { v: 1 as const, contact: { firstName: 'Sam', phone: '555-5555', futureField: 'private' }, ...keep };
  await f.standard.write({ owner, resource: profileResource, data: prior });
  expect(await f.get()).toEqual({ ok: true, revision: 1, record: { v: 1, contact: { firstName: 'Sam', phone: '555-5555' } } });
  const request = f.request();
  expect(await f.gate.profile({ ...request, command: { ...nextContact(1), record: prior } })).toBeNull();
  expect(await f.put(1)).toEqual({ ok: true, revision: 2 });
  expect((await f.standard.read({ owner, resource: profileResource }))?.data).toEqual({
    v: 1, ...keep, contact: { ...nextContact().record.contact, futureField: 'private' },
  });
  await f.standard.write({ owner, resource: profileResource, data: null });
  expect(await f.get()).toBeNull();
  expect(await f.put(0)).toBeNull();
  expect(await f.put(2)).toBeNull();
  expect(await f.standard.read({ owner, resource: profileResource })).toBeNull();
});

it('requires live independent verification at Vault even on a valid gate session', async t => {
  const f = await profileFixture(t);
  expect(await f.put()).toMatchObject({ revision: 1 });
  const req = f.request(), { grant } = req.authorization;
  for (const changes of [{ owner: delegate }, { enrollment: hash(2) }, { expires: grant.expires + 60 },
    { command: { ...contactRead, recordType: 'profile' } }, { command: { ...contactRead, owner } },
    { authorization: { ...req.authorization, wrapper: '0x1234' } },
    { authorization: { ...req.authorization, grant: { ...grant, sessionId: hash(6) } } },
    { authorization: { ...req.authorization, grant: { ...grant, operations: ['record.get','record.put','delete'] } } },
  ]) expect(await f.gate.profile({ ...req, ...changes } as PersonProfileRequest)).toBeNull();
  for (const config of [{ PRIVATE_AGENT_ACCOUNT: undefined }, { VAULT_KEY_SERVER_DELEGATE: delegate }])
    expect(await f.vault({ ...f.config, ...config }).profile(req)).toBeNull();
  f.checks.deny = true;
  expect(await f.get()).toBeNull();
  expect(await f.put(1)).toBeNull();
  f.checks.deny = false;
  let count = 0;
  f.checks.onState = () => { if (++count === 2) f.checks.deployed = true; };
  expect(await f.get()).toBeNull();
  f.checks.deployed = false;
  expect(await f.get()).toMatchObject({ revision: 1 });
  await f.person.interact({ op: 'profile.disable' });
  expect(await f.get()).toBeNull();
});

it('guards writes against a binding, a prior revocation or a missing pin even while the proof is checked', async t => {
  const f = await profileFixture(t);
  expect(await f.get()).toMatchObject({ revision: 0 });
  const { enrollment } = f.request();
  const bind = () => f.sqlite.prepare(`INSERT INTO vault_key_bindings
    (owner_address,server_id,vault_id,kms_key_ref,allowed_resources,classification_ceiling,ops,
     expires_at,authorization_json,authorization_hash) VALUES (?,'other','other','other','[]','internal','[]','old','{}','hash')`).run(owner);
  let count = 0;
  f.checks.onState = () => { if (++count === 2) bind(); };
  expect(await f.put()).toBeNull();
  expect(await f.get()).toBeNull();
  f.sqlite.exec('UPDATE vault_key_bindings SET revoked_at=CURRENT_TIMESTAMP');
  expect(await f.get()).toBeNull();
  f.sqlite.exec('DELETE FROM vault_key_bindings');
  f.sqlite.prepare("INSERT INTO vault_key_revocations(auth_digest,owner_address,server_id) VALUES ('revoked',?,'demo-mcp')").run(owner);
  expect(await f.put()).toBeNull();
  f.sqlite.exec('DELETE FROM vault_key_revocations');
  count = 0;
  f.checks.onState = () => { if (++count === 2)
    f.sqlite.prepare('UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP WHERE resource=?').run('private-agent:' + enrollment); };
  expect(await f.put()).toBeNull();
  expect(await f.get()).toBeNull();
  expect(f.rows().some(row => row.owner_address === owner)).toBe(false);
});

it('rejects ambiguous profile edits and replies containing unrequested data', () => {
  const good = nextContact(3);
  expect(personProfileCommand.safeParse(good).success).toBe(true);
  for (const contact of [{ firstName: 'A\nB' }, { unknown: 1 }, { location: { precision: 'country', street: 'x' } },
    { photo: 'data:image/svg+xml;base64,dd' }, { about: 'a'.repeat(301) }, { location: { precision: 'country', country: 'US' }, city: 'Denver' }])
    expect(personProfileCommand.safeParse({ ...good, record: { v: 1, contact } }).success).toBe(false);
  expect(checkedPersonProfileReply(good, { ok: true, revision: 4 })).toEqual({ ok: true, revision: 4 });
  expect(checkedPersonProfileReply(good, { ok: true, revision: 5 })).toBeNull();
  expect(checkedPersonProfileReply(good, { ok: true, revision: 4, record: good.record })).toBeNull();
  expect(checkedPersonProfileReply(contactRead, { ok: true, revision: 1, record: null })).toBeNull();
  expect(checkedPersonProfileReply(contactRead, { ok: true, revision: 0 })).toBeNull();
});

it('stops at expiration, refuses damaged rows and never treats key failure as absence', async t => {
  const f = await profileFixture(t);
  expect(await f.put()).toMatchObject({ revision: 1 });
  const request = f.request();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000 * request.expires);
  try {
    expect(await f.gate.profile(request)).toBeNull();
    expect(await f.gate.read(owner, accountDigest(request.authorization))).toBeNull();
  } finally { clock.mockRestore(); }
  f.state.failure = true;
  expect(await f.get()).toBeNull();
  f.state.failure = false;
  f.sqlite.prepare("UPDATE vault_objects SET ciphertext_b64='AAAA' WHERE owner_address=?").run(owner);
  expect(await f.get()).toBeNull();
  expect(await f.put(1)).toBeNull();
  expect(f.rows().find(row => row.owner_address === owner)?.rev).toBe(0);
});

it('requires a fresh ordinary VaultKeyBinding after deployment and opens the same envelope through that binding', async t => {
  const f = await profileFixture(t);
  expect(await f.put()).toMatchObject({ revision: 1 });
  const prior = f.request();
  f.checks.deployed = true;
  expect(await f.get()).toBeNull();
  const env = { ...service, ...f.config, DB: f.db, ESTATE_ID: 'ap1-estate', AKCS_TENANT_ID: 'ap1-estate',
    RPC_URL: 'https://chain.example.test', UNIVERSAL_SIGNATURE_VALIDATOR: address(7) };
  expect(await resolvePersonVault(env, owner)).toBeNull();
  const key = privateKeyToAccount(generatePrivateKey());
  const keysOnly = globalThis.fetch;
  // Simulated deployment with a new current custodian. Exercise the regular
  // ERC-1271 and manager dispatch with actual approval signatures and D1.
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (new URL(url).origin !== env.RPC_URL) return keysOnly(url, init);
    const { id, method, params } = JSON.parse(String(init.body));
    const answer = (result: string) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'eth_getCode' && params[0].toLowerCase() === owner) return answer('0x6001');
    if (method !== 'eth_call') throw Error('unexpected method');
    if (params[0].to.toLowerCase() === manager) return answer('0x' + '00'.repeat(32));
    if (params[0].to.toLowerCase() !== owner) throw Error('unexpected account');
    const { args } = decodeFunctionData({ abi: parseAbi(['function isValidSignature(bytes32,bytes) view returns (bytes4)']),
      data: params[0].data });
    const signer = await recoverMessageAddress({ message: { raw: args[0] }, signature: args[1] }).catch(() => null);
    return answer((signer === key.address ? '0x1626ba7e' : '0xffffffff') + '00'.repeat(28));
  });
  const params = { owner, vaultId: 'demo-mcp', kmsKeyRef: akcsVaultKeyRef(owner), serverKey: reservedTerms.issuer,
    allowedResources: [profileResource], classificationCeiling: 'internal', ops: ['read','write'] as ('read'|'write')[],
    expiresAt: new Date(Date.now() + 3600000).toISOString(), salt: 7n };
  const { authorization, digest } = buildVaultKeyAuthorization(env, params);
  const bind = (signature: Hex) => verifyAndStoreBinding(env, { ...params, authorization: { ...authorization, signature } });
  expect((await bind(prior.authorization.wrapper)).ok).toBe(false);
  expect(await bind(await key.signMessage({ message: { raw: digest } }))).toEqual({ ok: true });
  const regular = await resolvePersonVault(env, owner);
  if (!regular) throw Error('ordinary binding unavailable');
  const canRead = (resource: string) => buildVaultKeyVerifier(env).verify({
    binding: regular.binding, authorization: regular.authorization, now: new Date(),
    request: { vaultId: 'demo-mcp', serverId: 'demo-mcp', ownerPersonSA: owner, resource, op: 'read', classification: 'internal' },
  });
  expect((await canRead('vault:other')).ok).toBe(false);
  expect((await canRead(profileResource)).ok).toBe(true);
  expect((await regular.vault.read({ owner, resource: profileResource }))?.data).toEqual(nextContact().record);
  expect(f.rows().filter(row => row.owner_address === owner)).toHaveLength(1);
  f.checks.deployed = false;
  expect(await f.gate.profile(prior)).toBeNull();
});

it('reads the single owner assignment and distinguishes absence, failed reads and tombstones', async t => {
  const f = await profileFixture(t);
  const read = () => f.person.interact({ op: 'ask.begin', requestId: crypto.randomUUID() });
  expect(await read()).toMatchObject({ op: 'ask.begin', assignment: null });
  const resource = 'vault:archetype.assignment', data = { definitionDigest: hash(8), label: 'isolated example' };
  await f.standard.write({ owner, resource, data });
  expect(await read()).toMatchObject({ op: 'ask.begin', assignment: data });
  expect(JSON.stringify(f.rows())).not.toContain(data.label);
  f.checks.deployed = true;
  expect(await read()).toBeNull();
  f.checks.deployed = false;
  f.state.failure = true;
  expect(await read()).toBeNull();
  f.state.failure = false;
  await f.standard.tombstone(owner, resource);
  expect(await read()).toBeNull();
});

it('seals a pending proposal for the enrolled session and gates a single confirmation', async t => {
  const f = await profileFixture(t);
  const requestId = crypto.randomUUID(), proposalId = crypto.randomUUID();
  const record = { kind: 'note', title: 'private draft example', body: 'sample text' } as const;
  const playbookDigest = hash(7);
  expect(await f.person.interact({ op: 'ask.begin', requestId })).toMatchObject({ assignment: null });
  expect(await f.person.interact({ op: 'ask.stage', requestId, proposalId, record, playbookDigest }))
    .toEqual({ op: 'ask.stage', proposalId });
  expect(JSON.stringify(f.rows())).not.toContain(record.title);
  const confirm = () => f.person.interact({ op: 'ask.consume', requestId: crypto.randomUUID(), proposalId });
  expect(await confirm()).toEqual({ op: 'ask.consume', record, playbookDigest, assignment: null });
  expect(await confirm()).toBeNull();
});

async function workspaceFixture(t: { onTestFinished(fn: () => void): void }) {
  const file = new URL('../../agent-runtime/test/private-agent-storage-fixture.ts', import.meta.url);
  const { settings, fixture } = await import(/* @vite-ignore */ file.href);
  const ledger = new DatabaseSync(':memory:');
  const f = setup(settings.chainId);
  t.onTestFinished(() => { ledger.close(); f.sqlite.close(); });
  const vault = f.vault({ CHAIN_ID: String(settings.chainId) });
  const { issuer: iss, chainId, factory, town } = settings, epoch = 'ep_c7b8e40c8ce63342';
  const client = { issuer: iss, chainId, factory, town, epoch, client_id: 'directory', clientName: 'Directory',
    redirect_uri: 'https://directory.example/callback', governor: address(3), workspace: address(4),
    operations: ['directory.search'] };
  const { gate, person, actor } = fixture(ledger, vault, { town, epoch, clients: JSON.stringify([client]) });
  const { input: { session } } = await person(actor);
  const code_verifier = 's'.repeat(50);
  const request = { client_id: client.client_id, redirect_uri: client.redirect_uri, session_key: address(5),
    state: 'x'.repeat(32), code_challenge: createHash('sha256').update(code_verifier).digest('base64url'), code_challenge_method: 'S256' };
  const post = (op: string, data: object) => gate.workspace({ iss, chainId, command: { op, agent: actor, session, request, ...data } });
  const { review } = await post('review', {});
  const { redirect } = await post('approve', { review });
  const row = ledger.prepare('SELECT proof FROM workspace_sessions').get()!;
  const ref = row.proof as Hex;
  const record = await vault.read(actor, ref) as { proof: { enrollment: Hex; requestDigest: string; expires: number }; wrapper: string };
  const { sessionToken } = await gate.workspace({ iss, chainId, command: { op: 'token', client_id: client.client_id,
    redirect_uri: client.redirect_uri, code: new URL(redirect).searchParams.get('code'), code_verifier } });
  const status = () => gate.workspace({ iss, chainId, command: { op: 'status', sessionToken } });
  const read = () => vault.readWorkspace(actor, ref, record.proof.enrollment);
  const related = () => gate.workspace({ iss, chainId, command: { op: 'related-orgs', sessionToken } });
  return { ...f, vault, actor, ref, record, client, session, review, redirect, sessionToken, read, status, related };
}

it('keeps workspace consent sealed and invalidates it when its enrollment is removed', async t => {
  const f = await workspaceFixture(t);
  const { vault, actor, ref, record, client, session, review, redirect } = f;
  expect(record.proof).toMatchObject({ owner: actor, client, profile: 'ap-home-workspace-consent-v1' });
  const persisted = JSON.stringify([f.rows(), f.audit(), f.calls]);
  for (const secret of [session, review, redirect, f.sessionToken, record.wrapper, record.proof.requestDigest, client.redirect_uri])
    expect(persisted).not.toContain(secret);
  expect(await vault.read(owner, ref)).toBeNull();
  f.sqlite.prepare('UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP WHERE resource=?')
    .run('private-agent:' + record.proof.enrollment);
  expect(await vault.read(actor, ref)).toBeNull();
  expect(await f.read()).toBeNull();
  expect(await f.status()).toBeNull();
});

it('opens the two pinned records concurrently and audits two unwraps for a complete status lookup', async t => {
  const f = await workspaceFixture(t);
  const unwrap = '/v1/data-keys/unwrap';
  f.calls.length = 0;
  const authorization = await f.vault.read(f.actor, f.ref);
  const enrollment = await f.vault.read(f.actor, f.record.proof.enrollment);
  expect(f.calls).toEqual([unwrap, unwrap, unwrap]);
  expect(await f.read()).toEqual({ authorization, enrollment });
  // Both independent key calls must have started before either can finish.
  const kms = globalThis.fetch, both = Promise.withResolvers<void>();
  const auditCount = () => f.audit().filter(e => e.action === 'key-custody.envelope.unwrap').length;
  const before = auditCount();
  f.calls.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const answer = await kms(url, init);
    if (f.calls.length === 2) both.resolve();
    await both.promise;
    return answer;
  });
  expect(await f.status()).toMatchObject({ owner: f.actor, active: true });
  expect(f.calls).toEqual([unwrap, unwrap]);
  expect(auditCount() - before).toBe(2);
  f.calls.length = 0;
  f.state.failure = true;
  expect(await f.status()).toBeNull();
  expect(f.calls).toEqual([unwrap, unwrap]); // no unpaired retry
});

it('fetches both encrypted records in one snapshot and rechecks liveness for each gate call', async t => {
  const f = await workspaceFixture(t);
  const statements = vi.spyOn(f.db, 'prepare');
  const reads = () => statements.mock.calls.map(([sql]) => sql).filter(sql => sql.includes('FROM vault_objects'));
  for (const use of [f.status, f.related]) {
    statements.mockClear();
    f.calls.length = 0;
    expect(await use()).toMatchObject({ owner: f.actor });
    expect(reads()).toEqual([expect.stringContaining('SELECT *'), expect.stringContaining('count(*) AS live')]);
    expect(f.calls).toEqual(['/v1/data-keys/unwrap', '/v1/data-keys/unwrap']);
  }
  f.sqlite.prepare('UPDATE vault_objects SET rev=1 WHERE resource=?').run('private-agent:' + f.ref);
  f.calls.length = 0;
  expect(await f.status()).toBeNull();
  expect(await f.related()).toBeNull();
  expect(f.calls).toEqual([]);
});

it('refuses a partial pair before using the key service and never retries a missing envelope', async t => {
  const f = await workspaceFixture(t);
  const pin = 'private-agent:' + f.record.proof.enrollment;
  f.sqlite.prepare('UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP WHERE resource=?').run(pin);
  f.calls.length = 0;
  expect(await f.status()).toBeNull();
  expect(f.calls).toEqual([]);
});

it.runIf(process.env.AP_WORKSPACE_TIMINGS === '20')('measures encrypted workspace status with audited key calls', async t => {
  const f = await workspaceFixture(t);
  const kms = globalThis.fetch;
  const auditCount = () => f.audit().filter(e => e.action === 'key-custody.envelope.unwrap').length;
  for (const keyDelayMs of [0, 12]) {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (keyDelayMs) await new Promise(resolve => setTimeout(resolve, keyDelayMs));
      return kms(url, init);
    });
    for (let i = 0; i < 3; i++) expect(await f.status()).toMatchObject({ owner: f.actor, active: true });
    f.calls.length = 0;
    const before = auditCount();
    const samples: number[] = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const status = await f.status();
      samples.push(performance.now() - start);
      expect(status).toMatchObject({ owner: f.actor, active: true });
    }
    expect(f.calls).toEqual(Array(2 * samples.length).fill('/v1/data-keys/unwrap'));
    expect(auditCount() - before).toBe(f.calls.length);
    samples.sort((a, b) => a - b);
    process.stdout.write('Encrypted workspace status ' + JSON.stringify({
      keyDelayMs, count: samples.length, medianMs: (samples[9]! + samples[10]!) / 2,
      p95Ms: samples[18], unwrapsPerCheck: f.calls.length / samples.length,
    }) + '\n');
  }
  f.state.failure = true;
  expect(await f.status()).toBeNull();
}, 30_000);

it('refuses substituted workspace pins, another owner, wrong keys and an expired proof', async t => {
  const f = await workspaceFixture(t);
  const pin = f.record.proof.enrollment;
  const original = await f.vault.read(f.actor, pin);
  const other = { ...original, subject: hash(8) }, id = accountDigest(other);
  expect(await f.vault.put(f.actor, id, other)).toBe(true);
  expect(await f.vault.readWorkspace(f.actor, f.ref, id)).toBeNull();
  expect(await f.vault.readWorkspace(owner, f.ref, pin)).toBeNull();
  expect(await f.vault.readWorkspace(f.actor, id, pin)).toBeNull();
  expect(await f.vault.readWorkspace(f.actor, pin, f.ref)).toBeNull();
  f.calls.length = 0;
  for (const invalid of [f.ref, hash(0), '0xab' as Hex])
    expect(await f.vault.readWorkspace(f.actor, f.ref, invalid)).toBeNull();
  expect(f.calls).toHaveLength(0);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(f.record.proof.expires * 1000);
  try { expect(await f.read()).toBeNull(); } finally { clock.mockRestore(); }
  expect(await f.read()).not.toBeNull();
  f.sqlite.prepare('UPDATE vault_objects SET wrapped_dek_b64=(SELECT wrapped_dek_b64 FROM vault_objects WHERE resource=?) WHERE resource=?')
    .run('private-agent:' + pin, 'private-agent:' + f.ref);
  expect(await f.read()).toBeNull();
  expect(await f.status()).toBeNull();
});

for (const which of ['authorization', 'enrollment']) it('rechecks the ' + which + ' tombstone that races both unwraps', async t => {
  const f = await workspaceFixture(t);
  const kms = globalThis.fetch;
  const resource = 'private-agent:' + (which === 'authorization' ? f.ref : f.record.proof.enrollment);
  let removed = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const result = await kms(url, init);
    const req = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
    if (req.aadContext?.resource === resource) {
      f.sqlite.prepare('UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP WHERE resource=?').run(resource);
      removed = true;
    }
    return result;
  });
  expect(await f.read()).toBeNull();
  expect(removed).toBe(true);
});

it.for(Object.values(privateSignInHomes))('keeps an app’s records sealed in its own folder, versioned, bounded and tied to the enrollment at $estate (spec 471)', async ({ estate, chainId: chain, iss }, t) => {
  const f = setup(chain, estate); t.onTestFinished(() => f.sqlite.close());
  const v = f.vault({ CHAIN_ID: String(chain) }), pin = { ...enrollment, plan: { ...enrollment.plan, chainId: chain } }, ref = accountDigest(pin);
  expect(await v.put(owner, ref, pin)).toBe(true);
  const expires = Math.floor(Date.now() / 1000) + 30;
  // The permission itself is kept here first, and only for this Home's own origin and chain.
  const permission = (over: object = {}) => ({ grant: { profile: 'ap-reserved-app-access-v1', iss, chainId: chain, owner, enrollment: ref,
    initializationDigest: pin.plan.initializationDigest, method: 'email', controller: null, client_id: 'seed-bible-reader', app: '0x' + '77'.repeat(20),
    folder: 'seed-bible', operations: ['record.read', 'record.save'], nonce: hash(9), created: expires - 60, expires: expires - 60 + 7 * 24 * 3600, ...over }, wrapper: '0x01' });
  const keep = (p: object) => v.put(owner, accountDigest(p), p);
  expect(await keep(permission({ iss: 'https://other.example' }))).toBe(false);
  expect(await keep(permission({ chainId: chain + 1 }))).toBe(false);
  expect(await keep(permission())).toBe(true);
  const ask = (command: object, over: object = {}) => v.app({ owner, enrollment: ref, client_id: 'seed-bible-reader', folder: 'seed-bible', expires, command, ...over } as never);
  const name = 'highlights/JHN/3.jsonld', text = 'For God so loved';
  expect(await ask({ op: 'read', name })).toEqual({ op: 'read', record: null });
  expect(await ask({ op: 'save', name, revision: 0, text })).toEqual({ op: 'save', record: { name, revision: 1 } });
  expect(await ask({ op: 'save', name, revision: 0, text: 'other' })).toEqual({ refused: 'conflict' });
  expect(await ask({ op: 'save', name, revision: 1, text: text + '!' })).toEqual({ op: 'save', record: { name, revision: 2 } });
  expect(await ask({ op: 'read', name })).toEqual({ op: 'read', record: { name, revision: 2, text: text + '!' } });
  expect(await ask({ op: 'list' })).toEqual({ op: 'list', records: [{ name, revision: 2 }] });
  // Another app, another folder and another enrollment see nothing of it.
  expect(await ask({ op: 'list' }, { client_id: 'seed-bible' })).toEqual({ op: 'list', records: [] });
  expect(await ask({ op: 'read', name }, { folder: 'seed' })).toEqual({ op: 'read', record: null });
  expect(await ask({ op: 'read', name }, { enrollment: hash(5) })).toBeNull();
  expect(await ask({ op: 'read', name }, { expires: expires - 60 })).toBeNull();
  expect(JSON.stringify([f.rows(), f.audit()])).not.toContain(text);
  // Tampering with the stored version or moving the row to another name is refused, not served.
  f.sqlite.prepare("UPDATE vault_objects SET resource=replace(resource,'JHN/3','JHN/4') WHERE resource LIKE '%JHN/3%'").run();
  expect(await ask({ op: 'read', name: 'highlights/JHN/4.jsonld' })).toBeNull();
  // The person's enrollment gone: no read, no list, no save.
  f.sqlite.prepare("UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP WHERE resource LIKE 'private-agent:%'").run();
  for (const c of [{ op: 'list' }, { op: 'read', name }]) expect(await ask(c)).toBeNull();
  expect(await ask({ op: 'save', name: 'a', revision: 0, text })).not.toMatchObject({ op: 'save' });
});
