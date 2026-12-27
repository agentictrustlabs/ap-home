import { expect, it, vi } from 'vitest';
import { generateBrokerKeypair, mintIdToken } from '@agenticprimitives/connect';
import { issuingWorkspace, orgIssuer } from '@ap-home/shared/myorgwallet-issuer';

vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'faithnet.me'));
vi.mock('../_lib/verify-stewardship', () => ({
  verifyStewardship: async (_env: unknown, org: string, person: string, wire: any) =>
    wire.delegator === org && wire.delegate === person && wire.signature === 'valid',
  verifyOrgGrantToMember: async () => false,
}));
import { onRequestGet } from './related-orgs';
import { getServer, resolveOrigin } from '../_lib/server-broker';

it('returns only the current decision for the signed-in wallet user and the two chartered accounts', async () => {
  const me = '0x' + '1'.repeat(40);
  const base = 'https://home.test/connect/related-orgs?view=myorgwallet-admin';
  const store = new Map<string, string>();
  const keys = await generateBrokerKeypair('ES256');
  const env = {
    AUTH_CODES: { get: async (k: string) => store.get(k) ?? null },
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', keys.privateKey)),
    BROKER_KID: 'test', DEMO_SSO_AUD: 'demo-sso', RPC_URL: 'http://localhost:0',
  } as never;
  const { signer } = await getServer(env);
  const claims = { iss: resolveOrigin(new Request(base), env), sub: ('eip155:34348:' + me) as never, ttlSeconds: 3600 };
  const token = await mintIdToken({ ...claims, aud: 'myorgwallet' }, signer);
  const read = (extra = '', bearer = token) => onRequestGet({
    request: new Request(base + extra, { headers: { authorization: 'Bearer ' + bearer } }), env,
  } as never);
  const link = (org: string, relationship = 'steward', signature = 'valid') =>
    store.set('related:' + me + ':' + org, JSON.stringify({
      relationship, stewardshipDelegation: { delegator: org, delegate: me, signature },
    }));
  link('0x' + '2'.repeat(40));
  link(orgIssuer, 'member');
  link(issuingWorkspace, 'steward', 'revoked');
  expect(await (await read()).json()).toEqual({ person: me, admin: false });
  for (const account of [orgIssuer, issuingWorkspace]) {
    link(account);
    const response = await read();
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({ person: me, admin: true });
    store.set('member-mark:' + me + ':' + account, '1');
    expect(await (await read()).json()).toEqual({ person: me, admin: false });
  }
  expect((await read('&for=' + me)).status).toBe(403);
  expect((await read('', token + 'invalid')).status).toBe(401);
  expect((await read('', await mintIdToken({ ...claims, aud: 'saltexchange' }, signer))).status).toBe(403);
});
