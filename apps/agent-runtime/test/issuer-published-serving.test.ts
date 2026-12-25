// The runtime serves the estate issuer's public status documents from the bytes the issuer host's clock kept
// (`ISSUER_PUBLISHED`): it signs, reads and verifies nothing per request, and it never mixes this binding with another.
import { describe, expect, it } from 'vitest';
import { asResponse, issuerPublishDeps, resignDueStatusLists, serveIssuerStatus, type IssuerPublishDeps, type IssuerPublishEnv, type Served } from '../src/issuer-publish.js';

const issuer = { type: 'ap.estate-issuer.v1', statusMode: 'vault', agent: '0x' + '1'.repeat(40), chainId: 41, attestationRegistry: '0x' + 'd'.repeat(40), facets: [] };
const env = (change: Partial<IssuerPublishEnv> = {}): IssuerPublishEnv => ({ ISSUER: JSON.stringify(issuer), BROKER_ISS: 'https://home.hope.example', RPC_URL: 'https://rpc.example', CHAIN_ID: '41',
  OPS: {} as never, ...change });
const kept = (answer: Served | (() => never)) => { const asked: string[] = []; return { asked, get: async (path: string) => { asked.push(path); return typeof answer === 'function' ? answer() : answer; } }; };

describe('status documents from the issuer host’s kept set', () => {
  it('passes the kept bytes on with their short lifetime', async () => {
    const published = kept({ status: 200, body: 'signed-list', contentType: 'application/vc+jwt', cacheSeconds: 60 });
    const deps = issuerPublishDeps(env({ ISSUER_PUBLISHED: published }))!;
    const served = await serveIssuerStatus(deps, '/status/issuer-key%3Avc-jose%3Ahope-connect-1/revocation/0');
    expect(served).toEqual({ status: 200, body: 'signed-list', contentType: 'application/vc+jwt', cacheSeconds: 60 });
    expect(asResponse(served).headers.get('cache-control')).toBe('public, max-age=60');
    expect(published.asked).toEqual(['/status/issuer-key%3Avc-jose%3Ahope-connect-1/revocation/0']);
    await serveIssuerStatus(deps, '/status/revision');
    expect(published.asked.at(-1)).toBe('/status/revision');
    // The runtime's own cron signs nothing in this mode.
    expect(await resignDueStatusLists(deps)).toEqual({ signed: [], unavailable: [] });
  });

  it('never caches a refusal, caps a lifetime, and answers one fixed refusal when the host does not', async () => {
    const serve = async (answer: Served | (() => never)) => serveIssuerStatus({ published: kept(answer) } as unknown as IssuerPublishDeps, '/status/revision');
    expect(asResponse(await serve({ status: 503, body: '{"error":"status_not_published"}', contentType: 'application/json', cacheSeconds: 60 })).headers.get('cache-control')).toBe('no-store');
    expect((await serve({ status: 200, body: 'r', contentType: 'application/ap-status-revision+jwt', cacheSeconds: 86_400 })).cacheSeconds).toBe(300);
    expect(await serve(() => { throw Error('binding failed'); })).toMatchObject({ status: 503 });
    expect(await serve({ status: 302, body: '', contentType: 'text/plain' })).toMatchObject({ status: 503 });
  });

  it('refuses to start with this binding beside any other status binding or a bootstrap issuer', () => {
    const published = kept({ status: 200, body: 'x', contentType: 'application/vc+jwt' });
    for (const other of [{ AKCS_ISSUER_TOKEN: 't' }, { ISSUER_PUBLICATION_PINS: '{}' }, { ISSUER_STATUS_VAULT: { current: async () => null } }, { ISSUER: JSON.stringify({ ...issuer, statusMode: 'bootstrap' }) }])
      expect(() => issuerPublishDeps(env({ ISSUER_PUBLISHED: published, ...other } as never))).toThrow('conflicting_publication_bindings');
  });
});
