// Spec 450. The released Faithnet generation-4 contracts and Home demo picker used by the operator gates.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { type Address, type Hex } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { buildCaveat, buildVaultRecordScopeCaveat, mintDelegationToken, encodeAllowedMethodsTerms, encodeAllowedTargetsTerms, encodeTimestampTerms, hashDelegation, methodSelector, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';

export const home = 'https://www.faithnet.me';
export const runtime = 'https://a2a.faithnet.io';
export const chainId = 34348;
export const manager = '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490';
const clock = '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293';
const methods = '0x2d1C7730D29Ba8aEE1D02f59eF0BBE88b439560e';
const targets = '0x8421F81d4F5f7f64F2e518d8b2a12ef4C1d11088';

export function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
}
export const demoHandles = ['alice', 'bob', 'carol', 'dave', 'david', 'nathan'] as const;
export const declaredDemoHandles = [...demoHandles, 'elena', 'jpreg'] as const;
export async function fixtureAccount(handle: typeof declaredDemoHandles[number]) {
  const roster = await fetch(home + '/connect/demo-personas', { redirect: 'error' });
  assert.equal(roster.status, 200);
  const entry = (await roster.json()).personas.find((p: {handle: string}) => p.handle === handle);
  assert.match(entry?.sa ?? '', /^0x[a-f0-9]{40}$/i);
  const r = await post(home + '/connect/demo-signin', { handle, client_id: 'demo-web' });
  assert.equal(r.status, 200);
  const login = await r.json();
  assert.ok(typeof login.homeSession === 'string' && login.agent.toLowerCase() === entry.sa.toLowerCase());
  const actor = login.agent.toLowerCase() as Address;
  const claims = JSON.parse(Buffer.from(login.homeSession.split('.')[1], 'base64url').toString());
  assert.equal(claims.sub.toLowerCase(), 'eip155:' + chainId + ':' + actor);
  return { actor, handle, token: login.homeSession as string, name: login.agent_name ?? handle + '.me' };
}

type DemoPerson = Awaited<ReturnType<typeof fixtureAccount>>;

export async function askGrant(person: DemoPerson, delegate: Address, expires: number) {
  return signScopedGrant(person, delegate, expires, [buildCaveat(methods, encodeAllowedMethodsTerms([methodSelector('harness.ask')])),
    buildCaveat(targets, encodeAllowedTargetsTerms([person.actor]))]);
}

export const vaultEndpoint = 'https://edge.faithnet.io/mcp/vault/get';

export function vaultReadGrant(person: DemoPerson, delegate: Address, expires: number, recordType: string) {
  return signScopedGrant(person, delegate, expires, [buildVaultRecordScopeCaveat([
    { server: 'demo-mcp', resources: ['vault:' + recordType], ops: ['read'] },
  ])]);
}

export async function readDemoVaultRecord(grant: Delegation, delegate: PrivateKeyAccount, recordType: string,
    headers: Awaited<ReturnType<typeof homeHeaders>>) {
  const { token } = await mintDelegationToken({ iss: 'faithnet-aims-observer', aud: 'urn:mcp:server:person', sub: grant.delegator,
    delegation: grant, sessionKeyAddress: delegate.address, ttlSeconds: 60, usageLimit: 1 }, message => delegate.signMessage({ message }));
  const { authorization: _homeCredential, ...edgeHeaders } = headers;
  const response = await post(vaultEndpoint, { token, recordType }, edgeHeaders);
  return { status: response.status, body: await response.json() };
}

async function signScopedGrant(person: DemoPerson, delegate: Address, expires: number, scope: Delegation['caveats']) {
  const now = Math.floor(Date.now() / 1000);
  const grant: Delegation = { delegator: person.actor, delegate, authority: ROOT_AUTHORITY, salt: BigInt('0x' + randomBytes(16).toString('hex')),
    caveats: [buildCaveat(clock, encodeTimestampTerms(now - 30, expires)), ...scope], signature: '0x' };
  const digest = hashDelegation(grant, chainId, manager);
  const response = await post(home + '/connect/persona-sign', { digest }, { authorization: 'Bearer ' + person.token });
  assert.equal(response.status, 200);
  const { signature } = await response.json();
  assert.ok(typeof signature === 'string' && /^0x[0-9a-f]+$/i.test(signature));
  grant.signature = signature as Hex;
  return { digest, grant, wire: { ...grant, salt: grant.salt.toString() } };
}

export async function homeHeaders(person: Awaited<ReturnType<typeof fixtureAccount>>) {
  const csrf = await fetch(home + '/a2a/auth/csrf', { headers: { origin: home }, redirect: 'error' });
  const cookie = csrf.headers.get('set-cookie')?.split(';')[0];
  const csrfToken = (await csrf.json()).token;
  if (!cookie || typeof csrfToken !== 'string' || !csrfToken) throw new Error('Home CSRF session unavailable');
  return { origin: home, cookie, 'x-csrf-token': csrfToken, authorization: 'Bearer ' + person.token };
}
