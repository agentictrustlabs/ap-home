// Exercise the actual Home middleware and membership route with a locally signed
// browser session. Network, chain custody and the unavailable protected source
// are fixtures. The route must refuse before disclosing a private decision.
import { expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeAbiParameters } from 'viem';
import { accountDigest, newAccountAnchorSalt } from '@agenticprimitives/verifiable-credentials/account';
import { withRealAudit } from './helpers/audit-store.js';
import { membershipScope } from '../src/organization-member-profile.js';
import runtime from '../src/index.js';

it('requires origin, CSRF, a custody-grade session and current control of the actual member', async () => {
  const chainId = 34348, person = '0x' + '4'.repeat(40), org = '0x' + '2'.repeat(40);
  const key = privateKeyToAccount(generatePrivateKey());
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwks = { keys: [{ ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid: 'trial', alg: 'ES256', use: 'sig' }] };
  const origin = 'https://home.example.test', rpc = 'https://rpc.example.test';
  const api = 'https://runtime.example.test', now = Math.floor(Date.now() / 1000);
  const b64 = (x: object) => Buffer.from(JSON.stringify(x)).toString('base64url');
  async function session(role: string) {
    const jwt = b64({ alg: 'ES256', typ: 'agent-session+jwt', kid: 'trial' }) + '.' + b64({
      iss: origin, aud: 'home', sub: 'eip155:' + chainId + ':' + person, iat: now, exp: now + 600, jti: crypto.randomUUID(),
      assurance: 'onchain-confirmed', principal: { kind: 'siwe-eoa', id: key.address, assurance: 'onchain-confirmed', role },
    });
    return jwt + '.' + Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey,
      new TextEncoder().encode(jwt))).toString('base64url');
  }
  const draft = vi.fn(async () => null);
  const env = withRealAudit({
    CHAIN_ID: String(chainId), RPC_URL: rpc, ALLOWED_ORIGINS: origin, BROKER_ISS: origin,
    BROKER_JWKS_URL: origin + '/jwks', DEMO_SSO_AUD: 'home', CSRF_SECRET: 'ee'.repeat(32),
    ORGANIZATION_MEMBER_HOLDER: {}, ORGANIZATION_MEMBER_DECISIONS: { draft },
    ORGANIZATION_MEMBER_PILOT: JSON.stringify({
      type: 'ap.organization-member-pilot.v1', profile: 'ap-account-v1', org, chainId,
      definitionDigest: newAccountAnchorSalt(), policyDigest: newAccountAnchorSalt(), agreementDigest: newAccountAnchorSalt(),
      participants: [accountDigest(membershipScope(chainId, org, person, 'ap-account-v1'))],
      validFrom: now - 60, validUntil: now + 600, termsContext: 'urn:ap:organization', maxHeadAgeSeconds: 15, maxAnchorDelaySeconds: 60,
    }),
  });
  let controls = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    if (r.url === origin + '/jwks') return Response.json(jwks);
    if (!r.url.startsWith(rpc)) throw Error('unexpected service');
    const call = (q: { id: number; method: string }) => ({
      id: q.id, jsonrpc: '2.0', result: q.method === 'eth_chainId' ? '0x862c' : q.method === 'eth_getCode'
        ? '0x6000' : encodeAbiParameters([{ type: 'bool' }], [controls]),
    });
    const body = await r.json() as Parameters<typeof call>[0] | Parameters<typeof call>[0][];
    return Response.json(Array.isArray(body) ? body.map(call) : call(body));
  });
  try {
    const send = (path: string, init: RequestInit) => runtime.fetch(new Request(api + path, init), env as never, {} as ExecutionContext);
    const csrf = await send('/auth/csrf', { headers: { origin } });
    const token = (await csrf.json() as { token: string }).token;
    const full = await session('custody-grade');
    const act = async (auth?: string, extra = {}, site = origin, proof = token) =>
      send('/session/organization-member', { method: 'POST', headers: {
        origin: site, 'content-type': 'application/json', 'x-csrf-token': proof,
        ...(auth && { authorization: 'Bearer ' + auth }),
      }, body: JSON.stringify({ action: 'draft', purpose: 'consent', org, member: person, ...extra }) });
    expect((await act()).status).toBe(401);
    expect((await act(full, {}, origin, '')).status).toBe(403);
    expect((await act(full, {}, 'https://elsewhere.example.test')).status).not.toBe(200);
    expect((await act(await session('login-grade'))).status).toBe(403);
    expect((await act(full)).status).toBe(403);
    controls = true;
    expect((await act(full, { signer: person })).status).toBe(409);
    expect((await act(full, { member: org })).status).toBe(409);
    expect(draft).not.toHaveBeenCalled();
    const response = await act(full);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ error: 'membership_unavailable' });
    expect(draft).toHaveBeenCalledExactlyOnceWith({ org, member: person, signer: person, chainId, purpose: 'consent' });
  } finally {
    vi.unstubAllGlobals();
  }
});
