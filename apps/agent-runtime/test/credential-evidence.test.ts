import { signApprovedEstateBadge } from '../src/estate-badge-issue.js';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { recoverAddress, toHex, sha256, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hashDelegation, intentDigest, type Delegation } from '@agenticprimitives/delegation';
import { LocalEs256Signer, verifyEs256, p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { createEvidenceAuthority, deviceBinding, issueIntent, unsignedIssueGrant, type AuthorityConfig } from '../src/evidence/authority.js';
import {
  bitstringStatusEntries, buildOpenBadge, credentialDigestOf, credentialProfileDigests, issueVcJwt,
  type CredentialTypeDefinitionV1, type CredentialTypePolicyV1,
} from '@agenticprimitives/verifiable-credentials';
import { estateIssuerKeyId, statusListUrl } from '@ap-home/shared/estate-issuer-names';
import { createEstateBadgeApprover } from '../src/evidence/estate-approver.js';
import { ESTATE_CREDENTIAL_TYPES, ESTATE_VC_FACET_CREDENTIAL_TYPES, type MailboxReceiptLedger } from '../src/estate-credential-types.js';
import type { EstateBadgeOrder } from '../src/evidence/client.js';
import { grantSource, issuerGrant } from '../src/evidence/grants.js';
import { liveChecks } from '../src/evidence/chain.js';
import { evidenceLedger } from '../src/evidence/ledger.js';
import { evidenceCaller, externalIssuance, type OpenAcOrder, type WalletOrder } from '../src/evidence/client.js';
import { prepareReaderPurchase, readerPurchaseGate } from '../src/reader-purchase.js';
import { credentialIssuerDeps } from '../src/credential-issuer-deps.js';
import { observedChecksFrom } from './helpers/observed-chain.js';
import { buildReaderStanding, readerChildMandate, readerPredicateDigest, signedStandingWire } from '../src/reader-pass.js';

const a = (value: string) => ('0x' + value.repeat(40)) as Address;
const enforcers = { delegationManager: a('1'), digestBinding: a('2'), timestamp: a('3'), allowedMethods: a('4'),
  allowedTargets: a('5'), value: a('6') };
const org = privateKeyToAccount(generatePrivateKey());
const runtime = privateKeyToAccount(generatePrivateKey());
const actor = runtime.address.toLowerCase() as Address;
const subject = org.address.toLowerCase() as Address;
const publicKey = LocalEs256Signer.generate().publicJwk();
const holderKey = { kty: 'EC' as const, crv: 'P-256' as const, x: publicKey.x, y: publicKey.y };
const keyId = 'issuer-key:sd-jwt:member-test-1';
const chainId = 34348;
const tenantId = 'synthetic';
const time = Math.floor(Date.now() / 1000);
const issuer = 'I'.repeat(48);
const holder = 'H'.repeat(48);
const hashes = (s: string) => sha256(new TextEncoder().encode(s));
const order: OpenAcOrder = {
  kind: 'membership', subject, keyId, operation: a('a'), issuer: 'eip155:34348:' + subject, holderKey,
  akcsKeyId: 'test-issuer', credentialType: 'membership', size: '1k', claims: [{ key: 'member', value: '0000001' }],
};
const envelope = (request: unknown) => ({ chainId, tenantId, request });
const dbs: DatabaseSync[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); vi.unstubAllGlobals(); });

function bodyOf(token: string) {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
}

async function fixture(request: OpenAcOrder | WalletOrder = order) {
  const config: AuthorityConfig = {
    issuer: 'https://release.example.invalid', audience: 'akcs-instance-1', chainId, tenantId, enforcers,
    callers: (['issuer','holder'] as const).map(role => ({
      actor, role, tokenHash: hashes(role === 'issuer' ? issuer : holder), validFrom: time - 100, expiresAt: time + 900,
    })),
    facets: [{ actor, kind: request.kind, subject, keyId, credentialType: request.credentialType,
      ...(request.kind === 'wallet' ? {} : { akcsKeyId: request.akcsKeyId }) }],
  };
  const grant = unsignedIssueGrant(config, actor, request, time - 1);
  const wire = { ...grant.wire, signature: await org.sign({ hash: grant.digest }) };
  const db = new DatabaseSync(':memory:');
  dbs.push(db);
  const ledger = evidenceLedger(db, true);
  const managed = LocalEs256Signer.generate();
  const deviceKey = LocalEs256Signer.generate();
  const sign = vi.fn(async (bytes: Uint8Array) => managed.sign(bytes));
  const useDevice = vi.fn(async (bytes: Uint8Array, _ev: { evidenceToken: string; audience: string }) => deviceKey.sign(bytes));
  const revoked = new Set<Hex>();
  const checks = () => observedChecksFrom<Delegation>({
    delegationDigest: d => hashDelegation(d, chainId, enforcers.delegationManager),
    isRevoked: d => revoked.has(hashDelegation(d, chainId, enforcers.delegationManager)),
    verifySignature: async ({ signer, digest, signature }) =>
      (await recoverAddress({ hash: digest, signature })).toLowerCase() === signer.toLowerCase(),
  }, { CHAIN_ID: String(chainId), DELEGATION_MANAGER: enforcers.delegationManager });
  const deviceId = 'device:abc';
  const ports = {
    ...ledger, config: () => config, now: () => time, checks: async () => checks(), signer: { kid: 'release', sign },
    grant: vi.fn(async (_id: Hex) => wire), device: vi.fn(async () => ({ sign: useDevice })),
    deviceGrant: vi.fn(async () => ({
      binding: deviceBinding(config, actor, subject, deviceId), validFrom: time - 60, expiresAt: time + 60,
    })),
  };
  return { config, grant, wire, ports, deviceId, managed, sign, useDevice, revoked, db, release: createEvidenceAuthority(ports) };
}

describe('external issuance release', () => {
  it('checks the actual signed grant three times, binds the final bytes and consumes the grant across service restarts', async () => {
    const { release, ports, managed, grant, db } = await fixture();
    const prepared = await release(issuer, envelope(order));
    if (!('input' in prepared)) throw Error();
    const { input, evidenceToken, disclosures } = prepared;
    const parts = evidenceToken.split('.');
    expect(verifyEs256(managed.publicJwk(), new TextEncoder().encode(parts.slice(0,2).join('.')), Buffer.from(parts[2]!, 'base64url'))).toBe(true);
    expect(bodyOf(evidenceToken)).toMatchObject({ digest: hashes(input), issuer_key_id: keyId, credential_type: 'membership',
      iss: 'https://release.example.invalid', aud: 'akcs-instance-1', sub: subject, exp: time + 60 });
    expect(bodyOf(input).cnf.jwk).toEqual(holderKey);
    expect(disclosures.length).toBe(1);
    expect(ports.grant.mock.calls).toHaveLength(3);
    expect(ports.grant).toHaveBeenCalledWith(grant.id, expect.objectContaining({ actor, request: order }));
    const restart = createEvidenceAuthority({ ...ports, ...evidenceLedger(db) });
    await expect(restart(issuer, envelope(order))).rejects.toThrow();
    expect(ports.signer.sign).toHaveBeenCalledTimes(1);
  });

  it('denies absent or mismatched orders, caller substitution, raw bytes, unpinned facets and revoked authority', async () => {
    const { release, ports, revoked, grant, wire, sign } = await fixture();
    for (const request of [
      { ...order, claims: [{ key: 'member', value: '0000002' }] }, { ...order, keyId: 'issuer-key:other' },
      { ...order, digest: hashes('raw') }, { ...order, credentialType: 'StatusList2021Credential' },
      { ...order, subject: actor }, { ...order, issuer: 'eip155:42:' + subject }, { ...order, akcsKeyId: 'wrong' },
    ]) await expect(release(issuer, envelope(request))).rejects.toThrow();
    for (const token of [holder, 'x'.repeat(48), '']) await expect(release(token, envelope(order))).rejects.toThrow();
    await expect(release(issuer, { ...envelope(order), tenantId: 'other' })).rejects.toThrow();
    await expect(release(issuer, { ...envelope(order), chainId: 9 })).rejects.toThrow();
    ports.grant.mockRejectedValueOnce(Error('no independent approval'));
    await expect(release(issuer, envelope(order))).rejects.toThrow();
    ports.grant.mockResolvedValueOnce({ ...wire, signature: await runtime.sign({ hash: grant.digest }) });
    await expect(release(issuer, envelope(order))).rejects.toThrow();
    revoked.add(grant.digest);
    await expect(release(issuer, envelope(order))).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
  });

  it('does not release evidence when signing races withdrawal or the chain is unavailable', async () => {
    const { ports, revoked, grant, managed, release, sign } = await fixture();
    await expect(createEvidenceAuthority({ ...ports, checks: async () => { throw Error(); } })(issuer, envelope(order))).rejects.toThrow();
    sign.mockImplementationOnce(async bytes => { revoked.add(grant.digest); return managed.sign(bytes); });
    await expect(release(issuer, envelope(order))).rejects.toThrow();
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it('assembles scoped reader and MyOrgWallet credentials and rejects other purposes', async () => {
    const wallet: WalletOrder = { kind: 'wallet', keyId, subject, credentialType: 'MyOrgWalletStatement',
      operation: hashes('approval'), pseudonym: hashes('hidden'), expiresAt: time + 15, holderKey,
      draft: { type: 'TestCredential', statement: 'Test', validFrom: new Date().toISOString(), claims: { test: 'yes' } } };
    const reader: OpenAcOrder = { ...order, kind: 'reader', operation: hashes('settlement'), expiresAt: time + 7200,
      claims: [{ key: 'reader', value: '0000001' }], credentialType: 'reader' };
    for (const request of [reader, wallet]) {
      const { release } = await fixture(request);
      const result = await release(issuer, envelope(request));
      if (!('input' in result)) throw Error();
      expect(bodyOf(result.evidenceToken).digest).toBe(hashes(result.input));
      if (request === wallet) {
        expect(bodyOf(result.input).vct).toBe('MyOrgWalletStatement');
        expect(bodyOf(result.evidenceToken).exp).toBe(wallet.expiresAt);
        expect(result.disclosures.length).toBe(2);
      } else expect(bodyOf(result.input).exp).toBe(reader.expiresAt);
    }
  });
});

describe('delegated presentation release', () => {
  it('requires the holder binding and both live wires, mints only for this statement and refuses a second spend', async () => {
    const { release, deviceId, useDevice, sign, revoked } = await fixture();
    const audience = 'https://door.example.invalid';
    const day = Math.floor(time / 86400);
    const standing = buildReaderStanding({ person: subject, delegate: actor, audience, issuerKeyId: keyId, fromDay: day, toDay: day + 2,
      enforcers, chainId, delegationManager: enforcers.delegationManager, nowSeconds: time - 30 });
    const parent = signedStandingWire(standing, await org.sign({ hash: standing.ref }));
    const mandate = await readerChildMandate(parent, { actor, audience, day, issuerKeyId: keyId }, hash => runtime.sign({ hash }));
    const statement = { audience, predicateDigest: readerPredicateDigest(day), issuerKeyId: keyId };
    const challenge = 'openac:' + audience + ':00112233445566778899aabbccddeeff';
    const request = { kind: 'presentation', actor, holder: subject, keyId: deviceId, parent: parent.wire, mandate, statement, challenge };
    for (const bad of [{ keyId: 'unbound' }, { holder: actor }, { statement: { ...statement, issuerKeyId: 'issuer-key:other' } },
        { challenge: challenge.replace('door.', 'another.') }, { challenge: 'unbound' }])
      await expect(release(holder, envelope({ ...request, ...bad }))).rejects.toThrow();
    revoked.add(parent.ref);
    await expect(release(holder, envelope(request))).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
    revoked.clear();
    const result = await release(holder, envelope(request));
    expect(Object.keys(result)).toEqual(['signature']);
    expect(bodyOf(useDevice.mock.calls[0]![1].evidenceToken)).toMatchObject({
      venue: audience, predicate_digest: statement.predicateDigest, digest: hashes(challenge), sub: actor,
    });
    await expect(release(holder, envelope(request))).rejects.toThrow();
    await expect(release(holder, envelope({ ...request, challenge: challenge + '11' }))).rejects.toThrow();
    expect(useDevice).toHaveBeenCalledTimes(1);
  });
});

it('configured clients pin the endpoint, redact upstream errors and have no local signing path', async () => {
  const env = { CHAIN_ID: String(chainId), AKCS_TENANT_ID: tenantId, A2A_KMS_BACKEND: 'agentic-kms' };
  expect(credentialIssuerDeps(env)).toBeNull();
  const url = 'https://release.example.invalid';
  for (const invalid of [{ url: 'http://release.example.invalid' }, { url: url + '/custom' }, { holder: issuer }, { signingKey: 'wrong' }])
    expect(externalIssuance({ ...env, CREDENTIAL_EVIDENCE: JSON.stringify({ url, holder, issuer, ...invalid }) })).toBeNull();
  const configured = { ...env, CREDENTIAL_EVIDENCE: JSON.stringify({ url, issuer, holder }),
    AKCS_BASE_URL: 'https://keys.example.invalid', AKCS_CREDENTIAL_ISSUE_TOKEN: 'issue', AKCS_TOKEN: 'runtime',
    AKCS_ISSUER_TOKEN: 'status', AKCS_HOLDER_TOKEN: 'holder' };
  for (const token of [undefined, '', ' runtime', 'status ', 'holder'])
    expect(credentialIssuerDeps({ ...configured, AKCS_CREDENTIAL_ISSUE_TOKEN: token })).toBeNull();
  for (const name of ['ISSUANCE_EVIDENCE_ES256_KEY', 'PRESENTATION_EVIDENCE_ES256_KEY'])
    expect(evidenceCaller({ ...configured, [name]: 'forbidden' }, 'holder')).toBeNull();
  expect(evidenceCaller(configured, 'holder')).toEqual({ url, token: holder, tenantId, chainId });
  const { release } = await fixture();
  const send = vi.fn(async (target, init) => {
    expect(target).toBe(url + '/v1/credential-evidence');
    expect(init.redirect).toBe('error');
    expect(init.headers.authorization).toBe('Bearer ' + issuer);
    return Response.json(await release(issuer, JSON.parse(init.body)));
  });
  vi.stubGlobal('fetch', send);
  const client = credentialIssuerDeps(configured)!;
  expect((await client.prepareIssuance(order)).disclosures.length).toBe(1);
  send.mockResolvedValueOnce(new Response('private warning', { status: 403 }));
  await expect(client.prepareIssuance(order)).rejects.toThrow(/^credential_evidence_unavailable$/);
});

it('fetches live signed decisions from one approved issuer and fails closed if a subsequent read changes', async () => {
  const url = 'https://issuer.example.invalid';
  const token = 'z'.repeat(48);
  const { config, wire, grant, ports, sign } = await fixture();
  const intent = issueIntent(config, actor, order);
  for (const origin of ['http://issuer.example.invalid', url + '/', url + '/some/path', 'https://token@issuer.example.invalid'])
    expect(grantSource.safeParse({ source: 'issuer', origin }).success).toBe(false);
  const send = vi.fn(async (target, init) => {
    expect(target).toBe(url + '/v1/credential-issue-grants');
    expect(init.headers.authorization).toBe('Bearer ' + token);
    expect(init.redirect).toBe('error');
    expect(JSON.parse(init.body)).toEqual({ id: grant.id, intent });
    return Response.json({ id: grant.id, wire });
  });
  vi.stubGlobal('fetch', send);
  const resolve: (id: Hex, proposal: typeof intent) => Promise<unknown> =
    (id, proposal) => issuerGrant(url, token, id, proposal);
  send.mockResolvedValueOnce(Response.json({ id: hashes('wrong'), wire }));
  await expect(resolve(grant.id, intent)).rejects.toThrow();
  send.mockResolvedValueOnce(Response.json({ id: grant.id, wire })).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(createEvidenceAuthority({ ...ports, grant: resolve })(issuer, envelope(order))).rejects.toThrow();
  expect(sign).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(3);
});

it('uses fresh block-pinned reads for EIP-191 holder wires and native issuance wires, refusing wrong chain or stale state', async () => {
  const { config, grant, wire } = await fixture();
  const rpc = 'https://rpc.example.invalid';
  const validator = a('9');
  const head = { number: '0x45', hash: hashes('block'), timestamp: toHex(Math.floor(Date.now() / 1000)) };
  let chain = config.chainId;
  const blocks: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (req, opts) => {
    const { id, method, params } = JSON.parse(opts.body);
    let result;
    if (method === 'eth_chainId') result = toHex(chain);
    else if (method === 'eth_getBlockByNumber') result = head;
    else if (method === 'eth_getCode') {
      blocks.push(params[1]);
      result = '0x';
    } else if (method === 'eth_call') {
      blocks.push(params[1]);
      const { to, data } = params[0];
      if (to.toLowerCase() === validator) {
        const hash = ('0x' + data.slice(74, 138)) as Hex;
        const signature = ('0x' + data.slice(266, 396)) as Hex;
        result = toHex((await recoverAddress({ hash, signature })).toLowerCase() === subject, { size: 32 });
      } else throw Error('unexpected contract');
    } else throw Error('unexpected read');
    return Response.json({ jsonrpc: '2.0', id, result });
  }));
  const issuerChecks = await liveChecks(config, rpc, validator, 'issuer');
  const holderChecks = await liveChecks(config, rpc, validator, 'holder');
  const input = { signer: subject, digest: grant.digest, signature: wire.signature };
  const wrapped = { ...input, signature: await org.signMessage({ message: { raw: grant.digest } }) };
  expect((await issuerChecks.verifySignature(input)).answer).toBe(true);
  expect((await issuerChecks.verifySignature(wrapped)).answer).toBe(false);
  expect((await holderChecks.verifySignature(input)).answer).toBe(false);
  const accepted = await holderChecks.verifySignature(wrapped);
  expect(accepted).toMatchObject({ answer: true, observation: { digest: grant.digest, blockHash: head.hash } });
  expect(new Set(blocks)).toEqual(new Set([head.number]));
  chain += 1;
  await expect(liveChecks(config, rpc, validator, 'issuer')).rejects.toThrow('stale_chain');
  chain = config.chainId;
  head.timestamp = toHex(Math.floor(Date.now() / 1000) - 120);
  await expect(liveChecks(config, rpc, validator, 'holder')).rejects.toThrow('stale_chain');
});


it('requires the prover, independent enrollment and one durable reservation before charging a reader', async () => {
  const env = {
    CHAIN_ID: String(chainId), AKCS_TENANT_ID: tenantId, AKCS_HOLDER_TOKEN: 'device-lifecycle',
    PROVER: {}, PROVER_SECRET: 'secret', CREDENTIAL_EVIDENCE: JSON.stringify({ url: 'https://release.example.invalid', issuer, holder }),
  };
  for (const bad of [{ PROVER: undefined }, { PROVER_SECRET: ' ' }, { AKCS_HOLDER_TOKEN: '' },
      { AKCS_TOKEN: env.AKCS_HOLDER_TOKEN }, { CREDENTIAL_EVIDENCE: JSON.stringify({ url: 'https://release.example.invalid', issuer }) }])
    expect(readerPurchaseGate({ ...env, ...bad })).toBeNull();
  const { ports, release, deviceId, db, sign, useDevice } = await fixture();
  const request = { holder: subject, actor, keyId: deviceId };
  const send = vi.fn(async (_target, init) => {
    expect(init.headers.authorization).toBe('Bearer ' + holder);
    const result = await release(holder, JSON.parse(init.body)).catch(() => undefined);
    return result ? Response.json(result) : new Response(null, { status: 403 });
  });
  vi.stubGlobal('fetch', send);
  const reserve = readerPurchaseGate(env)!;
  await expect(reserve({ ...request, keyId: 'never-enrolled' })).resolves.toBe(false);
  const input = envelope({ kind: 'reader-purchase', ...request });
  await expect(release(issuer, input)).rejects.toThrow();
  const attempts = await Promise.all([reserve(request), reserve(request)]);
  expect(attempts.filter(Boolean)).toHaveLength(1);
  const restarted = createEvidenceAuthority({ ...ports, ...evidenceLedger(db) });
  await expect(restarted(holder, input)).rejects.toThrow();
  expect(sign).not.toHaveBeenCalled();
  expect(useDevice).not.toHaveBeenCalled();
});

it('keeps a public key reference across enrollment and payment retries, renewing only after confirmed expiry', async () => {
  const thumbprint = p256JwkThumbprint(holderKey);
  const device = { keyId: 'device:1', publicJwk: holderKey, thumbprint };
  const rows = new Map<string, unknown>();
  const holderCfg = { tenantId, baseUrl: 'https://keys.example.invalid' };
  const ports = {
    today: 12, issuer: subject, holderCfg,
    read: async (name: string) => ({ ok: true, data: rows.get(name) ?? null }),
    write: async (name: string, value: unknown) => { rows.set(name, value); return { ok: true }; },
    create: vi.fn(async () => {
      rows.set('credential.device-key:' + thumbprint, { type: 'ap.device-key.v1', thumbprint, publicJwk: holderKey,
        managed: { backend: 'akcs', ...holderCfg, keyId: device.keyId } });
      return device;
    }),
  };
  expect(await prepareReaderPurchase({ ...ports, read: async () => ({ ok: false, data: null }) })).toMatchObject({ ok: false });
  expect(ports.create).not.toHaveBeenCalled();
  expect(await prepareReaderPurchase(ports)).toMatchObject({ ok: true, device });
  const retry = await prepareReaderPurchase(ports);
  expect(retry).toMatchObject({ ok: true, device });
  expect(ports.create).toHaveBeenCalledTimes(1);
  expect(await prepareReaderPurchase({ ...ports, holderCfg: { ...holderCfg, tenantId: 'other' } })).toMatchObject({ ok: false });
  if (!retry.ok) throw Error();
  await retry.completed(15);
  expect(await prepareReaderPurchase(ports)).toMatchObject({ ok: false, error: 'reader_pass_already_active' });
  expect(ports.create).toHaveBeenCalledTimes(1);
  expect(await prepareReaderPurchase({ ...ports, today: 16 })).toMatchObject({ ok: true });
  expect(ports.create).toHaveBeenCalledTimes(2);
});

// A synthetic estate operator and a separate evidence authority. The workload
// has neither the grant caller nor the credential until approval succeeds.
// `kind` picks the row of the estate's credential type table; `mailbox` is the AUTHORITY's own receipt verifier and
// ledger (absent by default, as on an authority that was never given one).
const receiptJws = 'aGVhZGVy.cGF5bG9hZA.c2ln';
async function estateFixture(kind: 'member' | 'email' = 'member', mailbox?: { origin: string; audience: string;
  verifyMailboxReceipt?: (jws: string, expected: { estate: string; origin: string; audience: string; agent: string; now: number }) =>
    Promise<{ ok: true; addressCommitment: string; jti: string; checkedAt: number } | { ok: false; reason: string }>;
  receipts?: MailboxReceiptLedger }) {
  const row = ESTATE_CREDENTIAL_TYPES[kind];
  const base = await fixture();
  const { config, ports } = base;
  const estate = 'test-one';
  const homeOrigin = 'https://estate.example.invalid';
  const origin = 'https://approver.example.invalid';
  const token = 'A'.repeat(48);
  const member = a('a');
  const keyId = estateIssuerKeyId(estate, 'es256-vc-jose');
  const order: EstateBadgeOrder = {
    kind: 'estate-membership', subject, member, keyId, akcsKeyId: 'estate-issuer',
    credentialType: row.typeId as EstateBadgeOrder['credentialType'], operation: hashes('reserved-membership'),
  };
  const emailProfile = kind === 'email' ? row.profile(homeOrigin) : null;
  const definition: CredentialTypeDefinitionV1 = emailProfile?.definition ?? {
    id: order.credentialType, version: '1', jsonSchema: { uri: homeOrigin + '/type', digest: hashes('subject') },
    openBadge: { achievementType: 'Membership', criteria: 'Connected and accepted.' },
    issuerKinds: ['service'], disclosure: { alwaysDisclosed: ['achievement'], selectivelyDisclosable: [] },
  };
  const policy: CredentialTypePolicyV1 = emailProfile?.policy ?? {
    type: 'CredentialTypePolicyV1', version: '1', definitionDigest: credentialDigestOf(definition),
    subjectKinds: ['person'], issuerKinds: ['service'], assurance: 'estate-roster', requiredEvidence: ['custody-session'],
    maxEvidenceAgeSeconds: 300, maxLifetimeSeconds: 86400, statusMethods: ['BitstringStatusListEntry'],
    suites: ['vc+jwt'], requests: [],
  };
  const pins = credentialProfileDigests(definition, policy);
  const signingKey = LocalEs256Signer.generate();
  const { x, y } = signingKey.publicJwk();
  const publicKeyJwk = { kty: 'EC' as const, crv: 'P-256' as const, x, y };
  config.facets = [{ actor, subject, kind: order.kind, akcsKeyId: order.akcsKeyId, keyId, credentialType: order.credentialType,
    badge: { estate, homeOrigin, publicKeyJwk, ...pins } }];
  const connection: Record<string, unknown> & { accepted: boolean; expiresAt: number } = {
    estate, member, chainId, operation: order.operation, accepted: true, observedAt: time - 20, expiresAt: time + 45,
    ...(kind === 'email' ? { mailbox: true, receipt: receiptJws } : { custody: true }),
  };
  const facet = { keyId, subjectAgent: subject, suite: 'es256-vc-jose', publicKeyJwk, credentialTypes: [...ESTATE_VC_FACET_CREDENTIAL_TYPES] };
  const credentialStatus = bitstringStatusEntries({ index: 34, revocationList: statusListUrl(homeOrigin, keyId, 'revocation'),
    suspensionList: statusListUrl(homeOrigin, keyId, 'suspension') });
  const credential: Record<string, unknown> = kind === 'email' ? row.build({ homeOrigin, issuerDid: 'did:web:estate.example.invalid:a:' + subject,
    estateName: 'Example', chainId, member, id: crypto.randomUUID(), from: time - 10, credentialStatus }) : buildOpenBadge({
    definition, policyDigest: pins.policyDigest, id: 'urn:uuid:' + crypto.randomUUID(),
    issuerDid: 'did:web:estate.example.invalid:a:' + subject, issuerName: 'Example',
    recipient: 'did:pkh:eip155:' + chainId + ':' + member, name: 'Member', description: 'Estate membership',
    from: time - 10, until: time + 3600, credentialStatus,
  });
  const reservation = { operation: order.operation, issuer: 'eip155:' + chainId + ':' + subject, policyDigest: pins.policyDigest,
    slots: [{ list: keyId, index: 34 }, { list: estateIssuerKeyId(estate, 'es256-sd-jwt'), index: 54 }] };
  const badge = { credential, definition, policy, facet, reservation };
  const credentialDigest = credentialDigestOf(credential);
  const grant = unsignedIssueGrant(config, actor, order, time - 1, credentialDigest);
  const wire = { ...grant.wire, signature: await org.sign({ hash: grant.digest }) };
  const readConnection = vi.fn(async (): Promise<any> => connection);
  const readApprovedBadge = vi.fn(async () => badge);
  const accredited = vi.fn(async () => true);
  const mandate = vi.fn(async (input: { id: Hex }) => input.id === grant.id ? wire : null);
  const approve = createEstateBadgeApprover({
    origin, caller: { tokenHash: hashes(token), validFrom: time - 20, expiresAt: time + 60 },
    config: ports.config, now: ports.now, readConnection, readApprovedBadge, accredited, mandate,
  });
  const release = createEvidenceAuthority({ ...ports, grant: (id, intent) => issuerGrant(origin, token, id, intent),
    ...(mailbox ? { estateEvidence: { mailbox } } : {}) });
  const send = vi.fn(async (url: string, init: RequestInit) => {
    if (url === config.issuer + '/v1/credential-evidence' && new Headers(init.headers).get('authorization') === 'Bearer ' + issuer)
      return Response.json(await release(issuer, JSON.parse(String(init.body))));
    return approve(new Request(url, init));
  });
  vi.stubGlobal('fetch', send);
  const client = externalIssuance({ CHAIN_ID: String(chainId), AKCS_TENANT_ID: tenantId,
    CREDENTIAL_EVIDENCE: JSON.stringify({ url: config.issuer, issuer, holder }) })!;
  return { ...base, order, connection, badge, signingKey, grant, wire, credentialDigest, approve, origin, token,
    release, readConnection, readApprovedBadge, accredited, mandate, send, client, homeOrigin, estate, member };
}

describe('estate Open Badges evidence', () => {
  it('releases only the approved bytes through Connect custody and returns the common digest',async()=>{
    const f=await estateFixture();
    const issuingSign=vi.fn(async(key:string,bytes:Uint8Array,e:{audience:string;evidenceToken:string})=>{
      expect([key,e.audience]).toEqual([f.order.akcsKeyId,f.order.keyId]);
      expect(bodyOf(e.evidenceToken).credential_digest).toBe(f.credentialDigest);
      return f.signingKey.sign(bytes);
    });
    const approved=await f.client(f.order);
    const deps={prepareIssuance:async()=>approved,issuingSign};
    await expect(signApprovedEstateBadge(deps,f.order,{...f.badge.credential,name:'altered'},f.badge.facet))
      .rejects.toThrow('estate_badge_changed');
    expect(issuingSign).not.toHaveBeenCalled();
    const signed=await signApprovedEstateBadge(deps,f.order,f.badge.credential,f.badge.facet);
    expect(signed.digest).toBe(f.credentialDigest);
    expect(bodyOf(signed.jwt)).toEqual(f.badge.credential);
    expect(issuingSign).toHaveBeenCalledTimes(1);
  });

  it('re-reads independent approval and the exact signed mandate, matching Core vc+jwt bytes and envelope claims', async () => {
    const f = await estateFixture();
    const result = await f.client(f.order);
    expect(JSON.parse(String(f.send.mock.calls[0]![1].body))).toEqual(envelope(f.order));
    expect(f.readConnection).toHaveBeenCalledTimes(3);
    expect(f.readApprovedBadge).toHaveBeenCalledTimes(3);
    expect(f.accredited).toHaveBeenCalledTimes(3);
    expect(f.mandate).toHaveBeenCalledTimes(3);
    expect(f.mandate).toHaveBeenCalledWith({ id: f.grant.id, actor, order: f.order, credentialDigest: f.credentialDigest });
    const compact = await issueVcJwt(f.badge.credential, { facet: f.badge.facet, signer: f.signingKey });
    expect(result.input).toBe(compact.split('.').slice(0, 2).join('.'));
    expect(bodyOf(result.input).credentialSubject.achievement.id).toBe('urn:ap:EstateMembership');
    expect(bodyOf(result.evidenceToken)).toMatchObject({ issuer_key_id: f.order.keyId, sub: subject,
      digest: hashes(result.input), credential_type: 'OpenBadgeCredential', suite: 'es256-vc-jose',
      credential_digest: f.credentialDigest, exp: f.connection.expiresAt });
    expect(result.disclosures).toEqual([]);
    await expect(f.client(f.order)).rejects.toThrow('credential_evidence_unavailable');
    expect(f.sign).toHaveBeenCalledTimes(1);
    f.send.mockResolvedValueOnce(Response.json({ ...result, disclosures: ['unexpected'] }));
    await expect(f.client(f.order)).rejects.toThrow('credential_evidence_unavailable');
  });

  it('never accepts a caller document, status, grant digest, wrong actor, role or issuer key', async () => {
    const f = await estateFixture();
    const { order, config } = f;
    for (const extra of [{ credential: f.badge.credential }, { status: 'valid' }, { credentialDigest: f.credentialDigest },
      { member: actor }, { subject: actor }, { member: subject }, { keyId: 'issuer-key:sd-jwt:test-one-connect-1' },
      { akcsKeyId: 'replacement' }, { operation: '0x12' }, { credentialType: 'OpenBadgeCredential' }])
      await expect(f.release(issuer, envelope({ ...order, ...extra }))).rejects.toThrow();
    await expect(f.release(holder, envelope(order))).rejects.toThrow();
    expect(() => unsignedIssueGrant(config, actor, order, time)).toThrow();
    const intent = issueIntent(config, actor, order);
    const url = f.origin + '/v1/credential-issue-grants';
    for (const [target, token, request] of [
      [url, issuer, intent], [url + '?query', f.token, intent], [url, f.token, { ...intent, actor: subject }],
      [url, f.token, { ...intent, credentialDigest: f.credentialDigest }],
      [url, f.token, { ...intent, request: { ...order, credential: f.badge.credential } }],
    ] as const) {
      const response = await f.approve(new Request(target, { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ id: intentDigest(request), intent: request }) }));
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'issuer_grant_denied' });
    }
    expect(f.readConnection).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
  });

  it('requires current roster, custody, accreditation, pinned issuer profile, both reserved slots and the right member', async () => {
    const f = await estateFixture();
    const { connection, badge } = f;
    for (const extra of [{ accepted: false }, { custody: false }, { estate: 'other' }, { member: a('b') }, { chainId: 1 },
      { expiresAt: time }, { observedAt: time - 300 }, { observedAt: time + 1 }, { operation: hashes('other') }]) {
      f.readConnection.mockResolvedValueOnce({ ...connection, ...extra });
      await expect(f.client(f.order)).rejects.toThrow();
    }
    const { reservation, facet, credential, policy, definition } = badge;
    for (const extra of [{ reservation: { ...reservation, issuer: 'eip155:1:' + subject } },
      { reservation: { ...reservation, slots: reservation.slots.slice(0, 1) } },
      { reservation: { ...reservation, operation: hashes('other') } },
      { reservation: { ...reservation, slots: reservation.slots.map(s => ({ ...s, index: 9 })) } },
      { reservation: { ...reservation, policyDigest: hashes('other') } },
      { facet: { ...facet, suite: 'vc+jwt' } }, { facet: { ...facet, publicKeyJwk: holderKey } },
      { credential: { ...credential, sub: 'did:pkh:eip155:34348:' + a('b') } },
      { credential: { ...credential, iss: 'did:web:other.example.invalid:a:' + subject } },
      { policy: { ...policy, suites: ['es256-vc-jose'] } }, { definition: { ...definition, version: '2' } }]) {
      f.readApprovedBadge.mockResolvedValueOnce({ ...badge, ...extra });
      await expect(f.client(f.order)).rejects.toThrow();
    }
    f.accredited.mockResolvedValueOnce(false);
    await expect(f.client(f.order)).rejects.toThrow();
    expect(f.mandate).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
  });

  it('refuses changed reservations before release even if the VC list and credential are unchanged', async () => {
    const f = await estateFixture();
    const changed = structuredClone(f.badge);
    changed.reservation.slots[1]!.index++;
    f.readApprovedBadge.mockResolvedValueOnce(f.badge).mockResolvedValueOnce(changed);
    await expect(f.client(f.order)).rejects.toThrow();
    expect(f.mandate).toHaveBeenCalledTimes(2);
    expect(f.sign).not.toHaveBeenCalled();
  });

  it('requires a verifiable live issuer mandate over the actual credential and fails closed on withdrawal during signing', async () => {
    const f = await estateFixture();
    f.mandate.mockResolvedValueOnce(null);
    await expect(f.client(f.order)).rejects.toThrow();
    f.mandate.mockResolvedValueOnce({ ...f.wire, signature: await runtime.sign({ hash: f.grant.digest }) });
    await expect(f.client(f.order)).rejects.toThrow();
    const changed = unsignedIssueGrant(f.config, actor, f.order, time - 1, hashes('different-badge'));
    f.mandate.mockResolvedValueOnce({ ...changed.wire, signature: await org.sign({ hash: changed.digest }) });
    await expect(f.client(f.order)).rejects.toThrow();
    expect(f.sign).not.toHaveBeenCalled();
    f.sign.mockImplementationOnce(async bytes => { f.connection.accepted = false; return f.managed.sign(bytes); });
    await expect(f.client(f.order)).rejects.toThrow();
    expect(f.sign).toHaveBeenCalledTimes(1);
  });
});

// Email Verified is the second row of the estate's table, through the same approver and the same authority. What
// differs is the evidence: the approval must carry a mailbox challenge receipt, and the AUTHORITY verifies it again
// with its own verifier and spends it in its own ledger. Each refusal below is at the authority.
describe('estate Email Verified evidence (the authority layer)', () => {
  const seen = { ok: true as const, addressCommitment: 'c'.repeat(43), jti: 'j'.repeat(22), checkedAt: time - 25 };
  const ledger = (held = new Map<string, string>()): MailboxReceiptLedger => ({
    claim: async (jti, operation) => { if (!held.has(jti)) held.set(jti, operation); return held.get(jti) === operation; } });
  const mailbox = (over: object = {}) => ({ origin: 'https://estate.example.invalid', audience: 'estate-issuance',
    verifyMailboxReceipt: vi.fn(async () => seen), receipts: ledger(), ...over });

  it('releases the email credential’s exact bytes when the authority’s own verifier and ledger accept the receipt', async () => {
    const pins = mailbox();
    const f = await estateFixture('email', pins);
    const result = await f.client(f.order);
    const compact = await issueVcJwt(f.badge.credential, { facet: f.badge.facet, signer: f.signingKey });
    expect(result.input).toBe(compact.split('.').slice(0, 2).join('.'));
    expect(bodyOf(result.input)).toMatchObject({ type: ['VerifiableCredential', 'urn:ap:EstateEmailVerified'], credentialSubject: { mailboxVerified: true },
      holder: 'eip155:' + chainId + ':' + f.member });
    expect(bodyOf(result.evidenceToken)).toMatchObject({ issuer_key_id: f.order.keyId, sub: subject, digest: hashes(result.input),
      credential_type: 'urn:ap:EstateEmailVerified', suite: 'es256-vc-jose', credential_digest: f.credentialDigest });
    expect(result.disclosures).toEqual([]);
    // Verified at every live check, for this agent at this Home, by the authority itself.
    expect(pins.verifyMailboxReceipt).toHaveBeenCalledTimes(3);
    expect(pins.verifyMailboxReceipt).toHaveBeenCalledWith(receiptJws, { estate: f.estate, origin: f.homeOrigin, audience: 'estate-issuance',
      agent: 'eip155:' + chainId + ':' + f.member, now: time });
    expect(f.sign).toHaveBeenCalledTimes(1);
  });
  it('refuses with no receipt in the approval, even when the approver says the mailbox was confirmed', async () => {
    for (const edit of [{ receipt: undefined }, { receipt: 'not a jws' }, { mailbox: undefined, receipt: undefined, custody: true }, { mailbox: false }]) {
      const f = await estateFixture('email', mailbox());
      Object.assign(f.connection, edit);
      for (const k of Object.keys(f.connection)) if (f.connection[k] === undefined) delete f.connection[k];
      await expect(f.client(f.order)).rejects.toThrow('credential_evidence_unavailable');
      expect(f.sign).not.toHaveBeenCalled();
    }
  });
  it('refuses when the authority has no verifier, no ledger, or pins for another Home', async () => {
    for (const pins of [undefined, mailbox({ verifyMailboxReceipt: undefined }), mailbox({ receipts: undefined }), mailbox({ origin: 'https://other.example.invalid' })]) {
      const f = await estateFixture('email', pins);
      await expect(f.client(f.order)).rejects.toThrow('credential_evidence_unavailable');
      // The approver approved it; the authority did not.
      expect(f.mandate).toHaveBeenCalledTimes(1);
      expect(f.sign).not.toHaveBeenCalled();
    }
  });
  it('refuses an expired receipt', async () => {
    const f = await estateFixture('email', mailbox({ verifyMailboxReceipt: async () => ({ ok: false, reason: 'expired' }) }));
    await expect(f.client(f.order)).rejects.toThrow('credential_evidence_unavailable');
    const old = await estateFixture('email', mailbox({ verifyMailboxReceipt: async () => ({ ...seen, checkedAt: time - 300 }) }));
    await expect(old.client(old.order)).rejects.toThrow('credential_evidence_unavailable');
    expect(f.sign).not.toHaveBeenCalled();
    expect(old.sign).not.toHaveBeenCalled();
  });
  it('refuses a receipt for another agent', async () => {
    const verify = vi.fn(async (_jws: string, expected: { agent: string }) =>
      expected.agent === 'eip155:' + chainId + ':' + a('b') ? seen : { ok: false as const, reason: 'agent' });
    const f = await estateFixture('email', mailbox({ verifyMailboxReceipt: verify }));
    await expect(f.client(f.order)).rejects.toThrow('credential_evidence_unavailable');
    expect(verify).toHaveBeenCalledWith(receiptJws, expect.objectContaining({ agent: 'eip155:' + chainId + ':' + f.member }));
    expect(f.sign).not.toHaveBeenCalled();
  });
  it('refuses a receipt whose jti another issuance already spent', async () => {
    const f = await estateFixture('email', mailbox({ receipts: ledger(new Map([[seen.jti, hashes('another-issuance')]])) }));
    await expect(f.client(f.order)).rejects.toThrow('credential_evidence_unavailable');
    expect(f.sign).not.toHaveBeenCalled();
  });
  it('never approves one row on the other row’s badge or facet pins', async () => {
    const member = await estateFixture('member');
    const email = await estateFixture('email', mailbox());
    // An email order answered with a member approval, and the reverse.
    email.readApprovedBadge.mockResolvedValue(member.badge as never);
    await expect(email.client(email.order)).rejects.toThrow();
    expect(email.sign).not.toHaveBeenCalled();
  });
  it('the member row needs no mailbox port: its approval states the approver’s custody read', async () => {
    const f = await estateFixture('member');
    await expect(f.client(f.order)).resolves.toMatchObject({ disclosures: [] });
  });
});
