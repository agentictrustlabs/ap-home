import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { recoverAddress, toHex, sha256, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { LocalEs256Signer, verifyEs256, p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { createEvidenceAuthority, deviceBinding, issueIntent, unsignedIssueGrant, type AuthorityConfig } from '../src/evidence/authority.js';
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
