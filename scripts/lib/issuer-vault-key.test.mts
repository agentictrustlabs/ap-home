import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeVaultKeyUseTerms, decodeTimestampTerms, hashDelegation, VAULT_KEY_USE_ENFORCER } from '@agenticprimitives/delegation';
import { buildIssuerVaultAuthorization, issuerVaultCovered, issuerVaultKey, issuerVaultKeyWork, provisionChallenge, ISSUER_VAULT_RESOURCES, ISSUER_VAULT_KEY_DAYS } from './issuer-vault-key.mts';
import { PUBLICATION_RECORD_PREFIX, STATUS_RECORD_PREFIX, issuerStatusResources } from '../../apps/vault/src/credential-status-store.ts';
import { provisionChallengeHash } from '../../apps/vault/src/principal-proof.ts';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const issuer = hex('9'), serverKey = hex('5'), dm = hex('d'), ts = hex('7');
const facts = { issuer, serverKey, vaultId: 'vault-1', kmsKeyRef: 'akcs:vault-kek:' + issuer, chainId: 22, delegationManager: dm, timestampEnforcer: ts, nowSeconds: 1_000_000, salt: 7n };

test('the scope is the issuer host’s own three record families, as the vault names them', () => {
  const digest = hex('a', 64);
  const { resource, issued } = issuerStatusResources(digest);
  const covers = (r: string) => ISSUER_VAULT_RESOURCES.some((p) => r.startsWith(p.slice(0, -1)));
  for (const r of [resource, issued, 'vault:' + STATUS_RECORD_PREFIX + 'x', 'vault:' + PUBLICATION_RECORD_PREFIX + 'journal:22', 'vault:' + PUBLICATION_RECORD_PREFIX + 'delivery:member:' + hex('3')]) assert.ok(covers(r), r);
  for (const r of ['vault:message.body:1', 'vault:credential.request:x', 'vault:credential.device-key:x', 'profile', 'person-pii']) assert.ok(!covers(r), r);
  assert.ok(!(ISSUER_VAULT_RESOURCES as readonly string[]).includes('vault:*'));
  // Every record the issuer's modules name begins with one of the three.
  for (const file of ['estate-issuer-composition', 'estate-membership-issuance', 'estate-membership-ports', 'issuer-publication-journal', 'issuer-scheduled-publication', 'issuer-status-receipt', 'issuer-status-projection', 'credential-status-acts']) {
    const src = readFileSync(`apps/vault/src/${file}.ts`, 'utf8');
    for (const m of src.matchAll(/VAULT_RECORD_PREFIX\s*\+\s*([A-Za-z_']+[^;,)]*)/g)) assert.match(m[1]!, /^(PUBLICATION_RECORD_PREFIX|STATUS_RECORD_PREFIX|'credential\.issued:')/, `${file}: ${m[0]}`);
  }
});

test('a current binding that covers the three families is left alone; anything else is bound', () => {
  assert.equal(issuerVaultKeyWork({ bound: true, allowedResources: [...ISSUER_VAULT_RESOURCES] }).act, 'none');
  assert.equal(issuerVaultKeyWork({ bound: true, allowedResources: ['profile', 'vault:*'] }).act, 'none');
  assert.equal(issuerVaultKeyWork({ bound: true, allowedResources: ['vault:credential.status:*'] }).act, 'bind');
  assert.equal(issuerVaultKeyWork({ bound: false, stale: true, allowedResources: [...ISSUER_VAULT_RESOURCES] }).act, 'bind');
  assert.equal(issuerVaultKeyWork({ bound: false }).act, 'bind');
  assert.ok(!issuerVaultCovered(['*']) && !issuerVaultCovered([]));
});

test('the authorization: issuer to the vault’s key, one non-subdelegable use caveat for the three families, a signed term', () => {
  const b = buildIssuerVaultAuthorization(facts);
  assert.equal(b.delegation.delegator, issuer);
  assert.equal(b.delegation.delegate, serverKey);
  assert.equal(b.delegation.caveats.length, 2);
  const use = b.delegation.caveats.find((c) => c.enforcer.toLowerCase() === VAULT_KEY_USE_ENFORCER.toLowerCase())!;
  const grant = decodeVaultKeyUseTerms(use.terms);
  assert.deepEqual([...grant.resources], [...ISSUER_VAULT_RESOURCES]);
  assert.deepEqual([...grant.ops], ['read', 'write']);
  assert.equal(grant.classificationCeiling, 'internal');
  assert.equal(grant.noSubdelegation, true);
  assert.equal(grant.kmsKeyRef, facts.kmsKeyRef);
  assert.equal(grant.vaultId, 'vault-1');
  const term = decodeTimestampTerms(b.delegation.caveats.find((c) => c.enforcer === ts)!.terms);
  assert.equal(Number(term.validUntil), 1_000_000 + ISSUER_VAULT_KEY_DAYS * 86_400);
  assert.equal(b.expiresAt, new Date((1_000_000 + ISSUER_VAULT_KEY_DAYS * 86_400) * 1000).toISOString());
  assert.equal(b.digest, hashDelegation(b.delegation, 22, dm));
  assert.deepEqual(b.body.allowedResources, [...ISSUER_VAULT_RESOURCES]);
  // Refusals: a placeholder delegate, a key derived inside the Worker, a missing address.
  assert.throws(() => buildIssuerVaultAuthorization({ ...facts, serverKey: ('0x' + '0'.repeat(39) + '1') as never }), /no real key/);
  assert.throws(() => buildIssuerVaultAuthorization({ ...facts, kmsKeyRef: 'local-kek:' + issuer }), /derived inside/);
  assert.throws(() => buildIssuerVaultAuthorization({ ...facts, timestampEnforcer: '0x' as never }), /timestampEnforcer/);
});

test('the provision challenge is the one the vault verifies', () => {
  assert.equal(provisionChallenge(issuer.toUpperCase().replace('0X', '0x'), 123), provisionChallengeHash(issuer, 123));
});

function vault(state: { bound: boolean; allowed: string[]; provision?: number; refuse?: string }) {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ path, ...(body ? { body } : {}) });
    if (path.endsWith('/is-bound')) return Response.json({ ok: true, bound: state.bound, stale: false, allowedResources: state.allowed });
    if (path.endsWith('/server-info')) return Response.json({ serverId: 'vault-1', serverKey });
    if (path.endsWith('/provision')) return state.provision ? Response.json({ error: 'not_found' }, { status: state.provision }) : Response.json({ ok: true, kmsKeyRef: facts.kmsKeyRef });
    if (path.endsWith('/bind')) { if (state.refuse) return Response.json({ ok: false, reason: state.refuse }, { status: 401 }); state.bound = true; state.allowed = body!.allowedResources as string[]; return Response.json({ ok: true }); }
    return new Response('no', { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}
const input = { vaultUrl: 'https://vault.example', issuer, chainId: 22, delegationManager: dm, timestampEnforcer: ts, log: () => {}, now: () => 1_000_000_000, salt: () => 7n };

test('a read changes nothing, and a bound issuer is never bound twice', async () => {
  const unbound = vault({ bound: false, allowed: [] });
  assert.deepEqual(await issuerVaultKey({ ...input, run: false, fetch: unbound.f }).then((r) => [r.bound, r.sent]), [false, false]);
  assert.deepEqual(unbound.calls.map((c) => c.path), ['/custody/vault-key/is-bound']);
  const bound = vault({ bound: true, allowed: [...ISSUER_VAULT_RESOURCES] });
  let signed = 0;
  assert.deepEqual(await issuerVaultKey({ ...input, run: true, fetch: bound.f, sign: async () => { signed++; return '0x01'; } }).then((r) => [r.bound, r.sent]), [true, false]);
  assert.equal(signed, 0);
  assert.equal(bound.calls.length, 1);
});

test('a run proves control, provisions, signs the authorization, binds and reads again', async () => {
  const v = vault({ bound: false, allowed: [] });
  const signed: string[] = [];
  const r = await issuerVaultKey({ ...input, run: true, fetch: v.f, sign: async (d) => { signed.push(d); return '0xabcd'; } });
  assert.deepEqual([r.bound, r.sent], [true, true]);
  assert.deepEqual(v.calls.map((c) => c.path.split('/').pop()), ['is-bound', 'server-info', 'provision', 'bind', 'is-bound']);
  assert.equal(signed[0], provisionChallengeHash(issuer, 1_000_000));
  const bind = v.calls[3]!.body!;
  const authorization = bind.authorization as { signature: string; salt: string; delegator: string };
  assert.equal(authorization.signature, '0xabcd');
  assert.equal(authorization.salt, '7');
  assert.equal(signed[1], buildIssuerVaultAuthorization({ ...facts, nowSeconds: 1_000_000 }).digest);
  assert.deepEqual(bind.allowedResources, [...ISSUER_VAULT_RESOURCES]);
  assert.equal(bind.classificationCeiling, 'internal');
});

test('a vault that does not provision, or refuses the binding, stops the step with its reason', async () => {
  const sign = async () => '0x01' as const;
  await assert.rejects(issuerVaultKey({ ...input, run: true, sign, fetch: vault({ bound: false, allowed: [], provision: 404 }).f }), /does not provision keys/);
  await assert.rejects(issuerVaultKey({ ...input, run: true, sign, fetch: vault({ bound: false, allowed: [], refuse: 'signature_invalid' }).f }), /refused the issuer agent's binding: signature_invalid/);
  await assert.rejects(issuerVaultKey({ ...input, run: true, fetch: vault({ bound: false, allowed: [] }).f }), /needs the issuer agent's custodian/);
  await assert.rejects(issuerVaultKey({ ...input, vaultUrl: 'http://vault.example', run: false }), /HTTPS/);
});
