// The wiring around the estate's issuance chain (Ring 0 spec 465 §6.2.3): which authority the runtime asks, what
// the authority Worker's one endpoint accepts, and how it reaches the estate station.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { externalIssuance, ESTATE_AUTHORITY_ORIGIN, type EstateBadgeOrder, type OpenAcOrder } from '../src/evidence/client.js';
import { estateAuthorityPorts, estateAuthorityRequest, type EstateAuthorityEnv } from '../src/evidence/estate-authority-worker.js';
import { callBroker } from '../src/evidence/email-transport.js';
import { caller, emailExchange, estateCaller, estateExchange, estateTenant, nameCaller, nameExchange, pilotExchange } from '../src/evidence/email-workload.js';
import { estateAuthorityPort } from '../src/issuer-publication-stations.js';
import { credentialIssuerDeps, estateBadgeDeps } from '../src/credential-issuer-deps.js';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const issuer = 'I'.repeat(48), holder = 'H'.repeat(48);
const estateOrder: EstateBadgeOrder = { kind: 'estate-membership', subject: hex('1'), member: hex('3'), keyId: 'issuer-key:vc-jose:pilot-connect-1',
  akcsKeyId: 'key-1', credentialType: 'urn:ap:EstateMembership' as EstateBadgeOrder['credentialType'], operation: hex('a', 64) };
const otherOrder = { kind: 'membership', subject: hex('1'), keyId: 'issuer-key:sd-jwt:member-1', operation: hex('a'), issuer: 'eip155:41:' + hex('1'),
  holderKey: { kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) }, akcsKeyId: 'k', credentialType: 'membership', size: '1k', claims: [{ key: 'member', value: '1' }] } as unknown as OpenAcOrder;
const env = { CHAIN_ID: '41', AKCS_TENANT_ID: 'pilot', CREDENTIAL_EVIDENCE: JSON.stringify({ url: 'https://evidence.example', issuer, holder }) };
const evidenceAnswer = { input: 'aGVhZGVy.cGF5bG9hZA', evidenceToken: 'a.b.' + 'x'.repeat(86), disclosures: [] as string[] };
const signatureAnswer = { input: 'aGVhZGVy.cGF5bG9hZA', signature: 'x'.repeat(86), disclosures: [] as string[] };
afterEach(() => vi.unstubAllGlobals());

describe('which authority the runtime asks for an estate credential', () => {
  it('with no binding nothing changes: every order goes to the configured URL', async () => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json(evidenceAnswer));
    vi.stubGlobal('fetch', send);
    await expect(externalIssuance(env)!(estateOrder)).resolves.toEqual(evidenceAnswer);
    expect(send.mock.calls[0]![0]).toBe('https://evidence.example/v1/credential-evidence');
    expect(JSON.parse(String(send.mock.calls[0]![1].body))).toEqual({ chainId: 41, tenantId: 'pilot', request: estateOrder });
    // A signature is the estate authority's answer only: from the URL it is no answer.
    send.mockResolvedValueOnce(Response.json(signatureAnswer));
    await expect(externalIssuance(env)!(estateOrder)).rejects.toThrow('credential_evidence_unavailable');
  });

  it('with the binding, an estate order goes to it under the issuer token and never to the URL; other kinds are unchanged', async () => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ...evidenceAnswer, disclosures: ['ZGlzY2xvc3VyZQ'] }));
    vi.stubGlobal('fetch', send);
    const bound = vi.fn(async (request: Request) => {
      expect(request.url).toBe(ESTATE_AUTHORITY_ORIGIN + '/v1/credential-evidence');
      expect(request.headers.get('authorization')).toBe('Bearer ' + issuer);
      expect(await request.json()).toEqual({ chainId: 41, tenantId: 'pilot', request: estateOrder });
      return Response.json(signatureAnswer);
    });
    const prepare = externalIssuance({ ...env, ESTATE_CREDENTIAL_EVIDENCE: { fetch: bound } })!;
    await expect(prepare(estateOrder)).resolves.toEqual({ input: signatureAnswer.input, evidenceToken: '', disclosures: [], signature: signatureAnswer.signature });
    expect(send).not.toHaveBeenCalled();
    // A bound authority that refuses, fails or answers badly is the answer. The order is not then sent to the URL.
    for (const answer of [new Response(null, { status: 403 }), Response.json({ ...signatureAnswer, evidenceToken: evidenceAnswer.evidenceToken }),
      Response.json({ ...signatureAnswer, signature: 'short' }), Response.json({ ...signatureAnswer, disclosures: ['ZA'] }), Response.json({})]) {
      bound.mockResolvedValueOnce(answer);
      await expect(prepare(estateOrder)).rejects.toThrow('credential_evidence_unavailable');
    }
    bound.mockRejectedValueOnce(Error('unreachable'));
    await expect(prepare(estateOrder)).rejects.toThrow('credential_evidence_unavailable');
    expect(send).not.toHaveBeenCalled();
    // Another kind of order still goes to the URL, and a signature is no answer for it.
    await expect(prepare(otherOrder)).resolves.toMatchObject({ disclosures: ['ZGlzY2xvc3VyZQ'] });
    expect(send).toHaveBeenCalledTimes(1);
    send.mockResolvedValueOnce(Response.json(signatureAnswer));
    await expect(prepare(otherOrder)).rejects.toThrow('credential_evidence_unavailable');
    expect(bound).toHaveBeenCalledTimes(7);
  });
});

describe('the runtime’s dependencies for an estate credential', () => {
  it('needs no issuing caller where the estate authority is bound, and is unchanged where it is not', async () => {
    // Unbound: the issuing caller and the key service backend are required, as before.
    expect(estateBadgeDeps(env)).toBeNull();
    expect(credentialIssuerDeps(env)).toBeNull();
    const bound = estateBadgeDeps({ ...env, ESTATE_CREDENTIAL_EVIDENCE: { fetch: async () => Response.json(signatureAnswer) } })!;
    await expect(bound.prepareIssuance(estateOrder)).resolves.toMatchObject({ signature: signatureAnswer.signature, evidenceToken: '' });
    // It cannot be made to ask a key service: it holds no caller for one.
    await expect(bound.issuingSign('key-1', new Uint8Array(1), { evidenceToken: evidenceAnswer.evidenceToken, audience: 'a' })).rejects.toThrow('estate_badge_evidence');
    // The evidence caller itself is still required.
    expect(estateBadgeDeps({ CHAIN_ID: '41', AKCS_TENANT_ID: 'pilot', ESTATE_CREDENTIAL_EVIDENCE: { fetch: async () => new Response() } })).toBeNull();
  });
});

describe('the authority Worker’s one endpoint', () => {
  const ask = (init: { url?: string; method?: string; token?: string; headers?: Record<string, string>; body?: unknown }, ports = vi.fn(() => { throw Error('not reached'); })) =>
    estateAuthorityRequest(new Request(init.url ?? ESTATE_AUTHORITY_ORIGIN + '/v1/credential-evidence', {
      method: init.method ?? 'POST', headers: { authorization: 'Bearer ' + (init.token ?? issuer), 'content-type': 'application/json', ...init.headers },
      ...(init.method === 'GET' ? {} : { body: JSON.stringify(init.body ?? { chainId: 41, tenantId: 'pilot', request: estateOrder }) }) }), ports as never)
      .then(async (r) => ({ status: r.status, body: await r.json(), cache: r.headers.get('cache-control'), ports }));

  it('answers estate orders only, and says nothing about why it refuses', async () => {
    for (const bad of [{ url: ESTATE_AUTHORITY_ORIGIN + '/v1/credential-evidence?x=1' }, { url: 'https://evidence.example/v1/credential-evidence' }, { method: 'GET' },
      { token: 'short' }, { headers: { cookie: 'a=b' } }, { headers: { origin: 'https://home.example' } },
      { body: { chainId: 41, tenantId: 'pilot', request: otherOrder } }, { body: { chainId: 41, tenantId: 'pilot', request: { kind: 'wallet' } } }, { body: {} }]) {
      const out = await ask(bad);
      expect(out).toMatchObject({ status: 403, body: { error: 'evidence_denied' }, cache: 'no-store' });
      expect(out.ports).not.toHaveBeenCalled();
    }
    // An estate order reaches the policy; a policy that cannot be built, or that refuses, is the same 403.
    const reached = await ask({});
    expect(reached).toMatchObject({ status: 403, body: { error: 'evidence_denied' } });
    expect(reached.ports).toHaveBeenCalledTimes(1);
  });

  it('builds no policy from missing settings, and holds no evidence key', () => {
    const config = { tenantId: 'pilot', chainId: 41, issuer: 'https://evidence.example', audience: 'key-service',
      enforcers: { delegationManager: hex('a'), digestBinding: hex('b'), allowedMethods: hex('c'), allowedTargets: hex('d'), timestamp: hex('e'), value: hex('f') },
      facets: [], callers: [{ role: 'issuer', actor: hex('5'), tokenHash: hex('1', 64), validFrom: 1, expiresAt: 2 }] };
    const full = { AUTHORITY_CONFIG: JSON.stringify(config), UNIVERSAL_SIGNATURE_VALIDATOR: hex('9'), APPROVER_TOKEN: 'A'.repeat(48),
      ESTATE_APPROVER: { fetch: async () => new Response(null, { status: 403 }) }, AUTHORITY_LEDGER: { idFromName: (n: string) => n, get: () => ({}) },
      BROKER_CALLER: 'B'.repeat(48) } as unknown as EstateAuthorityEnv;
    const ports = estateAuthorityPorts(full);
    expect(ports.signer.kid).toBe('none');
    for (const missing of ['AUTHORITY_CONFIG', 'UNIVERSAL_SIGNATURE_VALIDATOR', 'APPROVER_TOKEN', 'ESTATE_APPROVER', 'AUTHORITY_LEDGER'] as const)
      expect(() => estateAuthorityPorts({ ...full, [missing]: undefined } as never)).toThrow();
  });
});

describe('the way to the estate station', () => {
  it('is the private network binding only, to the estate port, in the station’s one role', async () => {
    const answer = { signature: 'x'.repeat(86) };
    const vpc = { fetch: vi.fn(async (request: Request) => {
      expect(request.url).toBe('http://127.0.0.1:' + estateAuthorityPort + '/v1/estate-authority/issue');
      expect(request.headers.get('x-ap-authorization')).toBe('Bearer ' + 'B'.repeat(48));
      expect(request.redirect).toBe('manual');
      return Response.json(answer);
    }) };
    const bridge = { BROKER_CALLER: 'B'.repeat(48), BROKER_VPC: vpc, BROKER_STATION: 'estate' };
    const send = vi.fn();
    expect(estateAuthorityPort).toBe(8791);
    await expect(callBroker(bridge, 'issue', { a: 1 }, send)).resolves.toEqual(answer);
    // The estate station has one role, and no other station has it.
    for (const role of ['holder', 'issuer', 'vault'] as const) await expect(callBroker(bridge, role, {}, send)).rejects.toThrow('authority_offline');
    for (const station of [undefined, 'names', 'email', 'other']) await expect(callBroker({ ...bridge, BROKER_STATION: station }, 'issue', {}, send)).rejects.toThrow('authority_offline');
    // Never an address or an access token in place of the binding.
    await expect(callBroker({ BROKER_CALLER: bridge.BROKER_CALLER, BROKER_STATION: 'estate', BROKER_ORIGIN: 'https://station.example', BROKER_ACCESS_ID: 'id', BROKER_ACCESS_SECRET: 'secret' }, 'issue', {}, send))
      .rejects.toThrow('authority_offline');
    vpc.fetch.mockResolvedValueOnce(new Response('{"error":"approval_unavailable"}', { status: 403 }));
    await expect(callBroker(bridge, 'issue', {}, send)).rejects.toThrow('authority_offline');
    expect(send).not.toHaveBeenCalled();
    expect(vpc.fetch).toHaveBeenCalledTimes(2);
  });

  it('gives each estate its own tenant and callers, minted only by the estate exchange', async () => {
    expect(estateTenant('ap1')('vc')).toBe('ap1-issuer-v1');
    expect(estateCaller('ap1')('vc')).toBe('ap1-issuer-v1-vc');
    expect(estateExchange).toBe('https://10.60.1.5:9451/v1/estate-workload');
    for (const bad of ['', 'AP1', 'a', '../x', 'a b']) expect(() => estateTenant(bad)).toThrow('email_authority_refused');
    const bearer = 'b'.repeat(40), callerOf = estateCaller('ap1');
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ token: 't'.repeat(40) }));
    const exchange = pilotExchange(bearer, send as never, callerOf, estateExchange);
    await expect(exchange({ role: 'vc', subject: 'ap1-issuer-v1-vc', ttlSeconds: 30 })).resolves.toBe('t'.repeat(40));
    expect(send.mock.calls[0]![0]).toBe(estateExchange);
    // Another estate's subject is not this station's to ask for.
    await expect(exchange({ role: 'vc', subject: 'ap2-issuer-v1-vc', ttlSeconds: 30 })).rejects.toThrow('email_authority_refused');
    // A station's callers and its exchange go together.
    for (const [who, where] of [[callerOf, emailExchange], [callerOf, nameExchange], [caller, estateExchange], [nameCaller, estateExchange],
      [(role: string) => 'ap1-issuer-v1-' + role, estateExchange]] as const)
      expect(() => pilotExchange(bearer, send as never, who as never, where)).toThrow('email_authority_refused');
    expect(() => pilotExchange(bearer, send as never, nameCaller, nameExchange)).not.toThrow();
    expect(() => pilotExchange(bearer, send as never)).not.toThrow();
  });
});
