// Spec 470 T18, Home slice only. Actual login, locator, route and badge readers.
// Synthetic custody, delivery, vault listings and mail. No network or live chain.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateBrokerKeypair } from '@agenticprimitives/connect';
import { accountCredentialBody, accountDigest, encodeAccountObject, newAccountAnchorSalt, secureAccountBody,
  type AccountAgreementPins } from '@agenticprimitives/verifiable-credentials/account';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { FnContext } from '../_lib/server-broker';

const codes = new Map<string, string>(), custody = new Map<string, string>();
vi.mock('../_lib/email-sender', () => ({
  emailSendingEnabled: () => true,
  otpEmail: (to: string, code: string) => ({ to, code }),
  sendEmail: async (_env: unknown, msg: { to: string; code: string }) => { codes.set(msg.to, msg.code); return { ok: true }; },
}));
vi.mock('../_lib/kms-resolve', () => ({
  resolveKmsAgent: async (_env: unknown, _iss: string, hash: string) => ({ ok: true, agentId: custody.get(hash) }),
}));

const home = 'https://home.example.test', estate = 'example.estate', chainId = 34348;
const people = ['ab', 'cd'].map(id => ({
  address: ('0x' + id.repeat(20)) as `0x${string}`, email: id + '@example.test',
  agent: 'eip155:' + chainId + ':0x' + id.repeat(20),
}));

// Same record shape and digest key as the account holder. This fixture signs
// a PKH credential but makes no claim about real issuer trust or standing.
async function privateRecord(agent: string) {
  const key = privateKeyToAccount(generatePrivateKey());
  const organization = 'eip155:' + chainId + ':' + key.address.toLowerCase();
  const issuer = 'did:pkh:' + organization, subject = 'did:pkh:' + agent;
  const credentialType = 'OrganizationMember', definitionDigest = accountDigest({ credentialType });
  const policyDigest = accountDigest({ issuer, organization, authority: 'direct' });
  const agreement: AccountAgreementPins = {
    chainId, digest: accountDigest({ definitionDigest, policyDigest }), termsContext: 'urn:ap:test:terms',
    clockSkewSeconds: 0, maxHeadAgeSeconds: 10, maxSubjectControlSeconds: 60, maxAnchorDelaySeconds: 60,
    definitions: [{ credentialType, claims: ['organization', 'member'], definitionDigest, policyDigest,
      acceptsClaims: c => c.organization === organization && c.member === true }],
  };
  const validFrom = Math.floor(Date.now() / 1000);
  const body = accountCredentialBody({ issuer, subject, agreement, definitionDigest,
    claims: { organization, member: true }, validFrom, validUntil: validFrom + 1800 });
  const vc = await secureAccountBody('ApCredentialV1', body, agreement.digest,
    { did: issuer, custodyEpoch: 0, signTypedData: message => key.signTypedData(message) });
  return {
    record_type: 'credential.received:organization:ap-account-v1:' + accountDigest(vc),
    record: { type: 'ap.organization-member.v1', profile: 'ap-account-v1', requestDigest: newAccountAnchorSalt(),
      credential: encodeAccountObject(vc), opening: newAccountAnchorSalt() },
  };
}

async function broker() {
  const keys = new Map<string, string>();
  return {
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', (await generateBrokerKeypair('ES256')).privateKey)),
    BROKER_KID: 'trial', ALLOWED_ISSUER_HOSTS: 'home.example.test', DEMO_SSO_AUD: 'demo-sso', RPC_URL: 'http://localhost:0',
    AUTH_CODES: {
      get: async (k: string) => keys.get(k) ?? null,
      put: async (k: string, v: string) => { keys.set(k, v); },
      delete: async (k: string) => { keys.delete(k); },
      incr: async (k: string) => { const n = Number(keys.get(k) ?? 0) + 1; keys.set(k, String(n)); return n; },
      list: async () => ({ keys: [...keys.keys()].map(name => ({ name })), list_complete: true }),
      ttl: async () => null,
    },
  } as unknown as FnContext['env'];
}

afterEach(() => {
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules();
  custody.clear(); codes.clear();
});

describe('private Home synthetic observer, spec 470 T18', () => {
  it('requires both settings and keeps automatic issuance on existing deployments', async () => {
    vi.stubEnv('NEXT_PUBLIC_HOME_ROUTING', 'owner-choice');
    vi.stubEnv('NEXT_PUBLIC_HOME_CREDENTIALS', undefined);
    const { privateHomeCredentials } = await import('../../src/lib/home-routing');
    for (const ownerChoice of [false, true]) {
      expect(privateHomeCredentials(undefined, ownerChoice)).toBe(false);
      expect(privateHomeCredentials('automatic', ownerChoice)).toBe(false);
      expect(() => privateHomeCredentials('privat', ownerChoice)).toThrow();
    }
    expect(() => privateHomeCredentials('private', false)).toThrow();
    expect(privateHomeCredentials('private', true)).toBe(true);
    const { readVaultBadges } = await import('../../src/components/portal/CredentialBadges');
    const readVault = vi.fn();
    const record_type = 'credential.received:organization:ap-account-v1:0x' + 'a'.repeat(64);
    expect(await readVaultBadges({ holder: people[0]!.address, listVault: async () => [{ record_type }], readVault }, true)).toEqual([]);
    expect(readVault).not.toHaveBeenCalled();
  });

  it('only the holder sees a stored record across sign-in, return, recovery and a new device', async () => {
    vi.stubEnv('NEXT_PUBLIC_HOME_ROUTING', 'owner-choice');
    vi.stubEnv('NEXT_PUBLIC_HOME_CREDENTIALS', 'private');
    vi.stubEnv('NEXT_PUBLIC_HOME_ORIGIN', home);
    vi.stubEnv('NEXT_PUBLIC_ESTATE_NAME', estate);
    const { onRequestPost: start } = await import('./email-start');
    const { onRequestPost: verify } = await import('./email-verify');
    const { onRequestPost: issueLocator } = await import('./home-locator');
    const { readHomeLocator } = await import('../../src/home/home-locator');
    const { getServer } = await import('../_lib/server-broker');
    const { emailHash, readEmailFacet, ownersOfEmailHash, agentsOfEmailHash } = await import('../../src/lib/kv-indexer');
    const { declareEstateIfConfigured } = await import('../../src/home/onboarding');
    const { declareEstate } = await import('../../src/connect-client');
    const { beginEstateCredentials, finishEstateCredentials, estateCredentialsBegun } = await import('../../src/home/estate-credentials-client');
    const { readVaultBadges } = await import('../../src/components/portal/CredentialBadges');
    const { publicNameProposal } = await import('../../src/lib/public-name-proposal');
    const env = await broker(), { jwks } = await getServer(env);
    const external = vi.fn(async (path: string) => {
      if (path !== '/jwks') throw Error('Unexpected external request');
      return Response.json(jwks);
    });
    vi.stubGlobal('fetch', external);
    const sign = vi.fn(async () => '0x01' as const);
    const record = await privateRecord(people[0]!.agent);
    const observations = [];
    for (const [index, { email, agent, address }] of people.entries()) {
      const hash = await emailHash(email);
      custody.set(hash, agent);
      const stored = index === 0 ? [record] : [];
      const readVault = vi.fn(async () => stored[0]?.record);
      const source = { holder: address, listVault: async () => stored.map(({ record_type }) => ({ record_type })), readVault };
      const trace = [];
      external.mockClear();
      let file = '';
      for (const phase of ['cold', 'return', 'existing', 'named', 'locator']) {
        const request = (path: string, body: unknown) => new Request(home + '/connect/email/' + path,
          { method: 'POST', body: JSON.stringify(body), headers: { 'x-real-ip': '203.0.113.' + (10 + index) } });
        if (phase === 'named') {
          const p = publicNameProposal({ kind: 'public-name', name: 'unrelated-' + index + '.me', changes: { displayName: 'Gardener' } });
          expect(p).toEqual({ kind: 'public-name', name: 'unrelated-' + index + '.me', changes: { displayName: 'Gardener' } });
        }
        codes.delete(email);
        expect((await start({ env, request: request('start', { email }) })).status).toBe(200);
        const login = request('verify', { email, otp: codes.get(email) });
        if (phase === 'existing') login.headers.set('x-home-return', 'existing');
        if (phase === 'locator') {
          // Another browser has the signed file and an independently selected origin.
          vi.stubGlobal('window', { location: { origin: home } });
          const locator = await readHomeLocator(file);
          expect(locator.agent).toBe(agent);
          login.headers.set('x-home-return', locator.agent);
        }
        const response = await verify({ env, request: login });
        expect(response.status).toBe(200);
        const { token } = await response.json() as { token: string };
        expect(token).toBeTruthy();
        if (phase === 'cold') {
          const result = await issueLocator({ env, request: new Request(home + '/connect/home-locator',
            { method: 'POST', headers: { origin: home, authorization: 'Bearer ' + token } }) });
          expect(result.status).toBe(200);
          file = (await result.json() as { locator: string }).locator;
        }
        await declareEstateIfConfigured(address, 'email', { token });
        expect(await declareEstate(address, estate, sign)).toEqual({ ok: false, error: 'owner_choice_required' });
        await beginEstateCredentials(token);
        await finishEstateCredentials(token);
        expect(estateCredentialsBegun(token)).toBe(false);
        expect(await readEmailFacet(env.AUTH_CODES, email)).toBe(agent);
        expect(await agentsOfEmailHash(env.AUTH_CODES, hash)).toEqual([address]);
        const badges = await readVaultBadges(source, true);
        expect(badges).toHaveLength(stored.length);
        if (stored.length) expect(badges[0]).toMatchObject({ status: 'stored', title: 'Organization membership record' });
        expect(await readVaultBadges(source, false)).toEqual([]);
        expect(readVault).not.toHaveBeenCalled();
        const visible = await ownersOfEmailHash(env.AUTH_CODES, hash);
        expect(visible).toEqual([]);
        trace.push({ phase, visible, requests: external.mock.calls.slice() });
      }
      expect(external.mock.calls).toEqual([['/jwks', { credentials: 'omit', cache: 'no-store', redirect: 'error' }]]);
      observations.push(trace);
    }
    expect(sign).not.toHaveBeenCalled();
    expect(observations[0]).toEqual(observations[1]);
  });
});
