// THE KEY SERVICE'S RELEASE SIGNER (Ring 0 spec 465 §6.2.3, the direct arrangement): the one process on the operator's
// host that signs evidence for every estate, and what one estate's token can and cannot get from it.
import { describe, expect, it, vi } from 'vitest';
import { verifyEs256 } from '@agenticprimitives/key-custody';
import { RELEASE_ISSUANCE_PATH, RELEASE_PROBE_MESSAGE, RELEASE_REVISION_PATH, RELEASE_SIGNER_ORIGIN, createReleaseSigner, releaseClient, releaseKeyId, releaseProbe, releaseSignerConfig, releaseSignerRequest, reloadedReleaseConfig } from '../src/evidence/release-signer.js';
import { releaseSignerPort, estateAuthorityPort, estatePublicationPort, publicationStations } from '../src/issuer-publication-stations.js';
import { releaseFixture, tokenHashOf } from './helpers/direct-signer.js';

const hex = (c: string, n = 40) => '0x' + c.repeat(n);
const row = (estate: string, c: string) => ({ estate, issuance: { subject: hex(c), issuerKeyId: 'issuer-key:vc-jose:' + estate + '-connect-1', credentialTypes: ['urn:ap:EstateMember', 'urn:ap:EstateEmailVerified'] },
  revision: { tenantId: estate + '-issuer-v1', keyId: '11111111-2222-4333-8444-55555555555' + c, publicationKeyId: 'issuer-publication:' + estate + '-connect-1', issuer: 'eip155:41:' + hex(c) } });
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;
const headerOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString()) as Record<string, unknown>;
const verifies = (jwk: object, token: string) => { const [h, c, s] = token.split('.'); return verifyEs256(jwk as never, new TextEncoder().encode(h + '.' + c), Buffer.from(s!, 'base64url')); };

describe('the key service’s release signer', () => {
  const now = 1_800_000_000;
  const world = () => releaseFixture(() => now, [row('hope', '1'), row('pilot', '2')]);

  it('parses its configuration strictly: two authorities, and no two estates share a token, a facet or a revision key', () => {
    const { config } = world();
    expect(releaseSignerConfig(structuredClone(config))).toEqual(config);
    const change = (f: (c: typeof config) => void) => { const c = structuredClone(config); f(c); return c; };
    for (const bad of [
      change((c) => { c.revision.issuer = c.evidence.issuer; }), change((c) => { c.revision.audience = c.evidence.audience; }), change((c) => { c.revision.publicKeyJwk = c.evidence.publicKeyJwk; }),
      change((c) => { c.evidence.issuer = 'http://evidence.example'; }), change((c) => { (c.evidence.publicKeyJwk as Record<string, unknown>).d = 'private'; }),
      change((c) => { c.estates[1]!.tokenHash = c.estates[0]!.tokenHash; }), change((c) => { c.estates[1]!.issuance.issuerKeyId = c.estates[0]!.issuance.issuerKeyId; }),
      change((c) => { c.estates[1]!.revision.publicationKeyId = c.estates[0]!.revision.publicationKeyId; }), change((c) => { c.estates[1]!.estate = 'hope'; }),
      change((c) => { c.estates[0]!.revision.issuer = 'eip155:41:' + hex('9'); }), change((c) => { c.estates[0]!.issuance.credentialTypes = ['BitstringStatusListCredential']; }),
      change((c) => { c.estates[0]!.issuance.issuerKeyId = 'issuer-publication:hope-connect-1'; }), change((c) => { c.estates[0]!.revision.publicationKeyId = 'issuer-key:vc-jose:hope-connect-1'; }),
      change((c) => { c.estates[0]!.expiresAt = c.estates[0]!.validFrom; }), change((c) => { (c.estates[0] as unknown as Record<string, unknown>).extra = 1; }), change((c) => { (c as unknown as Record<string, unknown>).extra = 1; }),
    ]) expect(() => releaseSignerConfig(bad)).toThrow('release_not_configured');
  });

  it('writes issuance evidence only for the caller’s own facet, issuer agent and credential types, under the evidence key', async () => {
    const { signer, tokens, config, evidenceJwk, revisionJwk } = world();
    const claims = { digest: hex('a', 64), issuer_key_id: 'issuer-key:vc-jose:hope-connect-1', credential_type: 'urn:ap:EstateMember', suite: 'es256-vc-jose', credential_digest: hex('b', 64) };
    const out = await signer.issuance(tokens[0], { claims, until: now + 300 });
    expect(out.expiresAt).toBe(now + 30);
    expect(verifies(evidenceJwk, out.evidenceToken)).toBe(true);
    expect(verifies(revisionJwk, out.evidenceToken)).toBe(false);
    expect(headerOf(out.evidenceToken)).toEqual({ alg: 'ES256', typ: 'JWT', kid: await releaseKeyId(config.evidence.publicKeyJwk) });
    expect(claimsOf(out.evidenceToken)).toEqual({ ...claims, iss: config.evidence.issuer, aud: config.evidence.audience, sub: hex('1'), iat: now, nbf: now, exp: now + 30, jti: expect.any(String) });
    // Never past the asker's own lease.
    expect((await signer.issuance(tokens[0], { claims, until: now + 5 })).expiresAt).toBe(now + 5);
    for (const bad of [
      { claims: { ...claims, issuer_key_id: 'issuer-key:vc-jose:pilot-connect-1' }, until: now + 300 },   // another estate's facet
      { claims: { ...claims, credential_type: 'urn:ap:Other' }, until: now + 300 },
      { claims: { ...claims, credential_type: 'BitstringStatusListCredential' }, until: now + 300 },
      { claims: { ...claims, digest: 'a'.repeat(64) }, until: now + 300 }, { claims: { ...claims, sub: hex('2') }, until: now + 300 },
      { claims: { ...claims, tenant_id: 'pilot-issuer-v1' }, until: now + 300 }, { claims, until: now }, { claims }, { claims, until: now + 300, extra: 1 }, null,
    ]) await expect(signer.issuance(tokens[0], bad)).rejects.toThrow('release_refused');
    // The other estate's token gets its own facet and not this one.
    await expect(signer.issuance(tokens[1], { claims, until: now + 300 })).rejects.toThrow('release_refused');
    expect(claimsOf((await signer.issuance(tokens[1], { claims: { ...claims, issuer_key_id: 'issuer-key:vc-jose:pilot-connect-1' }, until: now + 300 })).evidenceToken).sub).toBe(hex('2'));
    for (const token of [undefined, 'short', 'x'.repeat(48)]) await expect(signer.issuance(token, { claims, until: now + 300 })).rejects.toThrow('release_refused');
  });

  it('writes a revision approval whose tenant, key and issuer come from the caller’s row and from nowhere else', async () => {
    const { signer, tokens, config, revisionJwk, evidenceJwk } = world();
    const out = await signer.revision(tokens[0], { sequence: 7, digest: hex('c', 64) });
    expect(verifies(revisionJwk, out.evidenceToken)).toBe(true);
    expect(verifies(evidenceJwk, out.evidenceToken)).toBe(false);
    expect(headerOf(out.evidenceToken).kid).toBe(await releaseKeyId(config.revision.publicKeyJwk));
    expect(claimsOf(out.evidenceToken)).toEqual({ iss: config.revision.issuer, aud: config.revision.audience, sub: 'eip155:41:' + hex('1'), iat: now - 15, exp: now + 45,
      tenant_id: 'hope-issuer-v1', key_id: '11111111-2222-4333-8444-555555555551', publication_key_id: 'issuer-publication:hope-connect-1', status_sequence: '7',
      signing_purpose: 'ES256_STATUS_REVISION_SHA256', digest: hex('c', 64) });
    expect(claimsOf((await signer.revision(tokens[1], { sequence: 7, digest: hex('c', 64) })).evidenceToken)).toMatchObject({ tenant_id: 'pilot-issuer-v1', sub: 'eip155:41:' + hex('2') });
    for (const bad of [{ sequence: 0, digest: hex('c', 64) }, { sequence: 7, digest: 'c'.repeat(64) }, { sequence: '7', digest: hex('c', 64) },
      { sequence: 7, digest: hex('c', 64), tenant_id: 'pilot-issuer-v1' }, { sequence: 7, digest: hex('c', 64), key_id: 'x' }, null])
      await expect(signer.revision(tokens[0], bad)).rejects.toThrow('release_refused');
  });

  it('answers a token only inside its window', async () => {
    let at = now;
    const w = releaseFixture(() => at, [row('hope', '1')]);
    const ask = () => w.signer.revision(w.tokens[0], { sequence: 1, digest: hex('c', 64) });
    await expect(ask()).resolves.toHaveProperty('evidenceToken');
    at = now + 86_400;
    await expect(ask()).rejects.toThrow('release_refused');
    at = now - 101;
    await expect(ask()).rejects.toThrow('release_refused');
  });

  it('serves two paths at its loopback address with fixed answers, and logs no token or body', async () => {
    const w = world();
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const request = (path: string, body: unknown, change: { token?: string; headers?: Record<string, string>; method?: string; origin?: string } = {}) =>
      releaseSignerRequest(new Request((change.origin ?? RELEASE_SIGNER_ORIGIN) + path, { method: change.method ?? 'POST',
        headers: { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer ' + (change.token ?? w.tokens[0]), ...change.headers }, ...(change.method === 'GET' ? {} : { body: JSON.stringify(body) }) }), () => w.signer);
    const good = { sequence: 3, digest: hex('c', 64) };
    const ok = await request(RELEASE_REVISION_PATH, good);
    expect(ok.status).toBe(200);
    expect(Object.keys(await ok.json() as object)).toEqual(['evidenceToken']);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    for (const refused of [request('/v1/release/other', good), request(RELEASE_REVISION_PATH, good, { token: 'x'.repeat(48) }), request(RELEASE_REVISION_PATH, good, { headers: { 'x-ap-authorization': 'Basic x' } }),
      request(RELEASE_REVISION_PATH, good, { headers: { 'content-type': 'text/plain' } }), request(RELEASE_REVISION_PATH, good, { method: 'GET' }),
      request(RELEASE_REVISION_PATH, good, { origin: 'https://elsewhere.internal' }), request(RELEASE_ISSUANCE_PATH, good), request(RELEASE_REVISION_PATH, { ...good, pad: 'x'.repeat(5000) })]) {
      const answer = await refused;
      expect([answer.status, await answer.json()]).toEqual([403, { error: 'release_refused' }]);
    }
    w.state.down = true;
    const away = await request(RELEASE_REVISION_PATH, good);
    expect([away.status, await away.json()]).toEqual([503, { error: 'release_unavailable' }]);
    const said = logged.mock.calls.map((c) => String(c[0])).join('\n');
    expect(said).toContain('release_signer_refused');
    for (const secret of [w.tokens[0]!, 'x'.repeat(48), good.digest, tokenHashOf(w.tokens[0]!)]) expect(said).not.toContain(secret);
    logged.mockRestore();
  });

  it('the estate’s client accepts one token and nothing else, and says only that the release is away', async () => {
    const w = world();
    const claims = { digest: hex('a', 64), issuer_key_id: 'issuer-key:vc-jose:hope-connect-1', credential_type: 'urn:ap:EstateMember' };
    const minted = await w.client().authority.mint('ignored', (now + 300) * 1000, claims);
    expect(minted.expiresAt).toBe((now + 30) * 1000);
    expect(claimsOf(minted.token)).toMatchObject({ ...claims, sub: hex('1') });   // the subject is the row's, never the asker's
    expect(claimsOf(await w.client().approve({ sequence: 2, digest: hex('c', 64) })).status_sequence).toBe('2');
    expect(w.state.asked.map((a) => a.path)).toEqual([RELEASE_ISSUANCE_PATH, RELEASE_REVISION_PATH]);
    await expect(w.client().authority.mint('x', (now + 300) * 1000, { ...claims, issuer_key_id: 'issuer-key:vc-jose:pilot-connect-1' })).rejects.toThrow('release_unavailable');
    await expect(releaseClient(undefined, w.tokens[0]).approve({ sequence: 2, digest: hex('c', 64) })).rejects.toThrow('release_unavailable');
    await expect(releaseClient(w.binding, 'short').approve({ sequence: 2, digest: hex('c', 64) })).rejects.toThrow('release_unavailable');
    for (const answer of [() => Response.json({ evidenceToken: 'a.b.c' }), () => Response.json({ evidenceToken: minted.token, more: 1 }), () => Response.redirect('https://elsewhere.example/', 302), () => { throw Error('down'); }])
      await expect(releaseClient({ fetch: async () => answer() }, w.tokens[0]).approve({ sequence: 2, digest: hex('c', 64) })).rejects.toThrow('release_unavailable');
  });

  it('is one loopback address for every estate: plain HTTP on a port no other station has', () => {
    expect(RELEASE_SIGNER_ORIGIN).toBe('http://127.0.0.1:' + releaseSignerPort);
    const taken = [estateAuthorityPort, estatePublicationPort, ...Object.values(publicationStations).flatMap((x) => [x.authorityPort, x.publicationPort]), 8794, 8795, 8798];
    expect(taken).not.toContain(releaseSignerPort);
  });

  it('a reload takes rows and nothing else: another issuer, audience or key keeps what is running', async () => {
    const w = world();
    const more = structuredClone(w.config);
    more.estates.push({ ...row('third', '3'), tokenHash: tokenHashOf('T'.repeat(48)), validFrom: now - 1, expiresAt: now + 60 });
    const next = reloadedReleaseConfig(w.config, more);
    expect(next.estates.map((e) => e.estate)).toEqual(['hope', 'pilot', 'third']);
    // The new row answers at once, under the same two keys; the first rows are as they were.
    const reloaded = createReleaseSigner(next, { now: () => now, evidence: { sign: async () => new Uint8Array(64) }, revision: { sign: async () => new Uint8Array(64) } });
    expect(claimsOf((await reloaded.revision('T'.repeat(48), { sequence: 1, digest: hex('c', 64) })).evidenceToken).tenant_id).toBe('third-issuer-v1');
    expect(claimsOf((await reloaded.revision(w.tokens[0], { sequence: 1, digest: hex('c', 64) })).evidenceToken).tenant_id).toBe('hope-issuer-v1');
    await expect(w.signer.revision('T'.repeat(48), { sequence: 1, digest: hex('c', 64) })).rejects.toThrow('release_refused');   // before the reload
    const fewer = structuredClone(w.config); fewer.estates.pop();
    expect(reloadedReleaseConfig(w.config, fewer).estates).toHaveLength(1);
    const change = (f: (c: typeof more) => void) => { const c = structuredClone(more); f(c); return c; };
    for (const bad of [change((c) => { c.evidence.issuer = 'https://another.example'; }), change((c) => { c.revision.audience = 'another'; }),
      change((c) => { c.evidence.publicKeyJwk = { ...c.evidence.publicKeyJwk, x: 'z'.repeat(43) }; }), change((c) => { c.estates[2]!.tokenHash = c.estates[0]!.tokenHash; }), null, 'text'])
      expect(() => reloadedReleaseConfig(w.config, bad)).toThrow('release_not_configured');
  });

  it('the operator’s probe names no credential: this estate’s facet, a digest of a fixed message, a type nobody issues, five minutes', async () => {
    const w = world();
    const ports = { now: () => now, evidence: { sign: async (m: Uint8Array) => w.evidenceKey.sign(m) }, revision: { sign: async () => { throw Error('never'); } } };
    const token = await releaseProbe(w.config, ports, 'hope');
    expect(verifies(w.evidenceJwk, token)).toBe(true);
    expect(headerOf(token)).toEqual({ alg: 'ES256', typ: 'JWT', kid: await releaseKeyId(w.config.evidence.publicKeyJwk) });
    const digest = '0x' + Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(RELEASE_PROBE_MESSAGE))).toString('hex');
    expect(claimsOf(token)).toEqual({ digest, issuer_key_id: 'issuer-key:vc-jose:hope-connect-1', credential_type: 'ap-release-scope-probe', iss: w.config.evidence.issuer, aud: w.config.evidence.audience,
      sub: hex('1'), iat: now, nbf: now, exp: now + 300, jti: expect.any(String) });
    // The serving path never writes this type for a caller, and an estate without a row has no probe.
    await expect(w.signer.issuance(w.tokens[0], { claims: { digest, issuer_key_id: 'issuer-key:vc-jose:hope-connect-1', credential_type: 'ap-release-scope-probe' }, until: now + 300 })).rejects.toThrow('release_refused');
    await expect(releaseProbe(w.config, ports, 'absent')).rejects.toThrow('release_refused');
    await expect(releaseProbe(w.config, { ...ports, evidence: { sign: async () => { throw Error('away'); } } }, 'hope')).rejects.toThrow('release_unavailable');
  });
});
