// THE ESTATE'S SIGNER WORKER (Ring 0 spec 465 §6.2.3, the direct arrangement): its ledger over SQLite, its three
// callers at the shared key service, the accreditor route and its settings. The issue decision is exercised end to
// end in estate-credentials-end-to-end.test.ts, and the publication with a real set built by the vault Worker in
// apps/vault/test/estate-issuer-worker.test.ts.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { LocalEs256Signer, p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { ESTATE_SIGNER_ORIGIN, ESTATE_SIGNER_PATHS, estateSignerConfig, keyServiceSigner, signerLedger } from '../src/evidence/estate-signer.js';
import { estateSignerOf, type EstateSignerEnv } from '../src/evidence/estate-signer-worker.js';
import { ACCREDITOR_LIST_PATH, ESTATE_PUBLICATION_PATH } from '../src/evidence/estate-publication-broker.js';
import { directSigner, issuePinsFixture, releaseFixture, RELEASE_REVISION, sqlOver, tokenHashOf } from './helpers/direct-signer.js';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const jwk = (c: string) => ({ kty: 'EC' as const, crv: 'P-256' as const, x: c.repeat(43), y: 'y'.repeat(43) });
const issuer = hex('1'), TENANT = 'hope-issuer-v1', facets = ['issuer-key:vc-jose:hope-connect-1', 'issuer-key:sd-jwt:hope-connect-1'];
const publication = {
  pins: { estate: 'hope', issuer: 'eip155:41:' + issuer, homeOrigin: 'https://home.hope.example', lists: facets, tenantId: TENANT, keyId: '11111111-2222-4333-8444-555555555555',
    publicationKeyId: 'issuer-publication:hope-connect-1', evidence: RELEASE_REVISION, chainId: 41, townEpoch: 'ep_town', resolver: hex('2'), predicate: hex('5', 64), maxPerHour: 6 },
  keys: { lists: [{ akcsKeyId: 'akcs-jose', publicKeyJwk: jwk('a') }, { akcsKeyId: 'akcs-sd', publicKeyJwk: jwk('b') }], revision: { publicKeyJwk: jwk('c') } },
};
const issue = () => issuePinsFixture({ estate: 'hope', chainId: 41, issuer, homeOrigin: publication.pins.homeOrigin, keyId: facets[0]!, akcsKeyId: 'akcs-jose', tenantId: TENANT, publicKeyJwk: jwk('a') });
const account = 'eip155:41:' + hex('a');
const accreditors = { tenant: 'ap1-accreditors-v1', maxPerHour: 2, entries: [{ account, keyId: 'acc-key-a', role: 'root-status' }] };
const window = (c: string) => ({ tokenHash: c.repeat(64), validFrom: 1, expiresAt: 2 });
const file = (change: Record<string, unknown> = {}) => JSON.stringify({ kms: { baseUrl: 'https://keys.example' }, issue: issue(), publication, accreditors,
  callers: { issue: window('a'), publication: window('b'), accreditors: [window('c')] }, ...change });

describe('the estate’s signer Worker', () => {
  it('keeps its ledger in SQLite: sequences never go down, receipts and operations are spent once, each kind has its hour', () => {
    const db = new DatabaseSync(':memory:');
    let at = 1_800_000_000;
    const hope = signerLedger(sqlOver(db), 'hope', () => at), other = signerLedger(sqlOver(db), 'other', () => at);
    const entry = (sequence: number, issuedAt: number, when: number) => ({ sequence, issuedAt, digest: '0x' + 'a'.repeat(64), at: when, maxPerHour: 3 });
    expect(hope.advance(entry(1, 100, 1000))).toBe(true);
    expect(hope.advance(entry(1, 100, 1001))).toBe(true);    // the same revision again
    expect(hope.advance(entry(1, 99, 1002))).toBe(false);    // an older issue time at this sequence
    expect(hope.advance(entry(3, 50, 1003))).toBe(true);
    expect(hope.advance(entry(2, 500, 1004))).toBe(false);   // the sequence goes down
    expect(hope.advance(entry(4, 600, 1005))).toBe(false);   // three in the hour
    expect(hope.advance(entry(4, 600, 1000 + 3601))).toBe(true);
    expect(other.advance(entry(1, 1, 1000))).toBe(true);     // another estate's rows are its own
    expect([1, 2, 3].map((n) => hope.attempt('publication', 5000 + n, 2))).toEqual([true, true, false]);
    expect(hope.attempt('accreditor:' + account, 5004, 2)).toBe(true);
    expect(other.attempt('publication', 5004, 2)).toBe(true);
    expect(hope.attempt('publication', 5001 + 3601, 2)).toBe(true);
    // Spend every key or none.
    expect(hope.consume('child:1', 'operation:1')).toBe(true);
    expect(hope.consume('child:2', 'operation:1')).toBe(false);
    expect(hope.consume('child:2')).toBe(true);
    expect(hope.consume()).toBe(false);
    expect(hope.consume('x', 'x')).toBe(false);
    // First value wins, for a day.
    expect(hope.bind('receipt:j', 'operation:1')).toBe(true);
    expect(hope.bind('receipt:j', 'operation:1')).toBe(true);
    expect(hope.bind('receipt:j', 'operation:2')).toBe(false);
    at += 24 * 3600 + 1;
    expect(hope.bind('receipt:j', 'operation:2')).toBe(true);
    expect(hope.consume('child:1')).toBe(true);
    db.close();
  });

  it('asks the shared key service once per signature, each purpose under its own caller token, with evidence only where the purpose takes it', async () => {
    const key = LocalEs256Signer.generate();
    const { x, y } = key.publicJwk() as { x: string; y: string };
    const publicKeyJwk = { kty: 'EC', crv: 'P-256', x, y, kid: p256JwkThumbprint({ kty: 'EC', crv: 'P-256', x, y }) };
    const sent: { url: string; bearer: string | null; tenant: string | null; body?: Record<string, unknown> }[] = [];
    const send = (async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const body = init.body ? JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as Uint8Array)) as Record<string, unknown> : undefined;
      sent.push({ url: String(url), bearer: headers.get('authorization'), tenant: headers.get('x-akcs-tenant') ?? headers.get('x-tenant-id'), ...(body ? { body } : {}) });
      const data = { keyId: 'k', keyVersion: 1, protectionLevel: 'CVM_WRAPPED', publicKeyJwk };
      if (String(url).endsWith('/public-key')) return Response.json(data);
      const message = typeof body!.signingInput === 'string' ? new TextEncoder().encode(body!.signingInput) : null;
      // A digest request is signed over the digest's preimage here only because the test holds it.
      const signature = message ? await key.sign(message) : await key.sign(preimage);
      return Response.json({ ...data, signature: '0x' + Buffer.from(signature).toString('hex'), signatureEncoding: 'RS_64' });
    }) as typeof fetch;
    const preimage = new TextEncoder().encode('aGVhZGVy.cGF5bG9hZA');
    const tokens = { issue: 'issue-token-' + 'i'.repeat(32), status: 'status-token-' + 's'.repeat(32), revision: 'revision-token-' + 'r'.repeat(32) };
    const sign = keyServiceSigner('https://keys.example', tokens, send);
    const evidence = { audience: 'issuer-publication:hope-connect-1', evidenceToken: 'e.v.d' };
    await sign({ tenantId: TENANT, caller: 'status', keyId: 'k', purpose: 'ES256_STATUS_SHA256', message: preimage });
    await sign({ tenantId: TENANT, caller: 'revision', keyId: 'k', purpose: 'ES256_STATUS_REVISION_SHA256', message: preimage, evidence });
    await sign({ tenantId: TENANT, caller: 'issue', keyId: 'k', purpose: 'ES256_ISSUE_SHA256', message: preimage, evidence: { audience: facets[0]!, evidenceToken: 'i.s.s' } });
    const signs = sent.filter((s) => s.url.endsWith('/sign'));
    expect(signs.map((s) => [s.bearer, s.body!.signingPurpose, s.body!.authority])).toEqual([
      ['Bearer ' + tokens.status, 'ES256_STATUS_SHA256', undefined],
      ['Bearer ' + tokens.revision, 'ES256_STATUS_REVISION_SHA256', evidence],
      ['Bearer ' + tokens.issue, 'ES256_ISSUE_SHA256', { audience: facets[0], evidenceToken: 'i.s.s' }],
    ]);
    expect(sent.every((s) => s.url.startsWith('https://keys.example/v1/keys/k/'))).toBe(true);
    // Evidence on a list, none on a revision or an issue, a caller with no token: refused here, nothing sent.
    const before = sent.length;
    await expect(sign({ tenantId: TENANT, caller: 'status', keyId: 'k', purpose: 'ES256_STATUS_SHA256', message: preimage, evidence })).rejects.toThrow();
    await expect(sign({ tenantId: TENANT, caller: 'revision', keyId: 'k', purpose: 'ES256_STATUS_REVISION_SHA256', message: preimage })).rejects.toThrow();
    await expect(sign({ tenantId: TENANT, caller: 'issue', keyId: 'k', purpose: 'ES256_ISSUE_SHA256', message: preimage })).rejects.toThrow();
    await expect(sign({ tenantId: 'ap1-accreditors-v1', caller: 'accreditor', keyId: 'k', purpose: 'ES256_STATUS_SHA256', message: preimage })).rejects.toThrow('estate_signer_not_configured');
    expect(sent.length).toBe(before);
    expect(() => keyServiceSigner('https://keys.example', { ...tokens, status: 'short' })).toThrow('estate_signer_not_configured');
  });

  it('signs an accreditor list for its own caller only, in the accreditors’ tenant, and knows none of the station’s routes', async () => {
    const at = 1_800_000_000_000;
    const parsed = estateSignerConfig(file());
    const release = releaseFixture(() => at / 1000, []);
    const asked: unknown[] = [];
    const signer = directSigner({ issue: parsed.issue, publication: parsed.publication, accreditors: parsed.accreditors! }, { issue: 'i'.repeat(43), publication: 'p'.repeat(43), accreditors: ['c'.repeat(43)] }, () => at, {
      release: release.client(), custodies: async () => false, readCommitment: async () => hex('0', 64),
      sign: async (ask) => { asked.push({ ...ask, message: new TextDecoder().decode(ask.message) }); return new Uint8Array(64).fill(7); } });
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const body = { account, keyId: 'acc-key-a', signingInput: 'aGVhZGVy.cGF5bG9hZA' };
    const ask = (path: string, token: string, origin = ESTATE_SIGNER_ORIGIN) => signer.fetch(new Request(origin + path, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer ' + token }, body: JSON.stringify(body) }));
    const ok = await ask(ESTATE_SIGNER_PATHS.accreditorList, 'c'.repeat(43));
    expect([ok.status, await ok.json()]).toEqual([200, { signature: Buffer.from(new Uint8Array(64).fill(7)).toString('base64url') }]);
    expect(asked).toEqual([{ tenantId: 'ap1-accreditors-v1', caller: 'accreditor', keyId: 'acc-key-a', purpose: 'ES256_STATUS_SHA256', message: body.signingInput }]);
    // Another route's token, the station's routes, the station's address: refused with one word.
    for (const refused of [ask(ESTATE_SIGNER_PATHS.accreditorList, 'p'.repeat(43)), ask(ESTATE_SIGNER_PATHS.accreditorList, 'i'.repeat(43)), ask(ESTATE_SIGNER_PATHS.publish, 'c'.repeat(43)),
      ask(ACCREDITOR_LIST_PATH, 'c'.repeat(43)), ask(ESTATE_PUBLICATION_PATH, 'p'.repeat(43)), ask(ESTATE_SIGNER_PATHS.accreditorList, 'c'.repeat(43), 'http://127.0.0.1:8799')]) {
      const answer = await refused;
      expect(answer.status).toBe(403);
      expect(Object.keys(await answer.json() as object)).toEqual(['error']);
    }
    expect(asked).toHaveLength(1);
    const said = logged.mock.calls.map((c) => String(c[0])).join('\n');
    for (const secret of ['c'.repeat(43), 'p'.repeat(43), account, body.signingInput, tokenHashOf('c'.repeat(43))]) expect(said).not.toContain(secret);
    logged.mockRestore();
    signer.db.close();
  });

  it('answers a caller only inside its window', async () => {
    let at = 1_800_000_000_000;
    const parsed = estateSignerConfig(file());
    const signer = directSigner({ issue: parsed.issue, publication: parsed.publication, accreditors: parsed.accreditors! }, { issue: 'i'.repeat(43), publication: 'p'.repeat(43), accreditors: ['c'.repeat(43)] }, () => at, {
      release: releaseFixture(() => at / 1000, []).client(), custodies: async () => false, readCommitment: async () => hex('0', 64), sign: async () => new Uint8Array(64).fill(7) });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ask = () => signer.fetch(new Request(ESTATE_SIGNER_ORIGIN + ESTATE_SIGNER_PATHS.accreditorList, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer ' + 'c'.repeat(43) }, body: JSON.stringify({ account, keyId: 'acc-key-a', signingInput: 'a.b' }) }));
    expect((await ask()).status).toBe(200);
    at += 86_400_000;
    expect((await ask()).status).toBe(403);
    vi.restoreAllMocks();
    signer.db.close();
  });

  it('is not configured without every token of its own, two tokens the same, or its release binding', () => {
    const db = new DatabaseSync(':memory:');
    const env = { SIGNER_CONFIG: file(), AKCS_ISSUE_TOKEN: 'i'.repeat(48), AKCS_STATUS_TOKEN: 's'.repeat(48), AKCS_REVISION_TOKEN: 'r'.repeat(48), AKCS_ACCREDITOR_TOKEN: 'c'.repeat(48),
      RELEASE_SIGNER: { fetch: async () => new Response(null, { status: 500 }) }, RELEASE_TOKEN: 't'.repeat(48), RPC_URL: 'https://rpc.example', TOWN_EPOCH: 'ep_town',
      TOWN_FINALITY: { fetch: async () => new Response(null, { status: 500 }) } } as unknown as EstateSignerEnv;
    expect(estateSignerOf(env, sqlOver(db))).toBeTypeOf('function');
    for (const change of [{ AKCS_ISSUE_TOKEN: '' }, { AKCS_REVISION_TOKEN: undefined }, { AKCS_ACCREDITOR_TOKEN: undefined }, { AKCS_STATUS_TOKEN: 'i'.repeat(48) }, { RELEASE_SIGNER: undefined }, { SIGNER_CONFIG: '{}' }, { SIGNER_CONFIG: undefined }])
      expect(() => estateSignerOf({ ...env, ...change } as unknown as EstateSignerEnv, sqlOver(db)), JSON.stringify(change)).toThrow('estate_signer_not_configured');
    db.close();
  });
});
