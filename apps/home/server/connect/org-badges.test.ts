// /connect/org-badges: who may ask, what the library's own gate decides, and that only verified badges are listed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keccak256, toBytes } from 'viem';

const ORG = '0x' + 'a1'.repeat(20);
const PERSON = '0x' + 'b2'.repeat(20);
const who = vi.fn();
const listing = vi.fn();
const verify = vi.fn();
vi.mock('../_lib/person-bearer', () => ({ personFromBearer: (...a: unknown[]) => who(...a) }));
vi.mock('./library', () => ({ libraryListing: (...a: unknown[]) => listing(...a) }));
vi.mock('@ap-home/shared/myorgwallet-issuer', () => ({ verifyWorkspaceCredential: (...a: unknown[]) => verify(...a) }));

import { orgBadges } from './org-badges';

const b64 = (v: unknown) => btoa(JSON.stringify(v));
const hashOf = (n: number) => '0x' + n.toString(16).padStart(64, '0');
function stored(n: number, receipt = true) {
  const hash = hashOf(n);
  return [
    { id: hash.slice(2), name: hash + '.json', folder: 'MyOrgWallet/Credentials', accessPolicy: 'private',
      bytesB64: b64({ type: 'EnvelopedVerifiableCredential', id: 'data:application/vc+sd-jwt,sd' + n + '~' }) },
    ...(receipt ? [{ id: keccak256(toBytes('myorgwallet/delivery/' + hash)).slice(2), name: hash + '.json', folder: 'MyOrgWallet/IssuerBindings',
      accessPolicy: 'private', bytesB64: b64({ binding: {}, delivery: 'sd' + n + '~kb', salt: '0x' + '00'.repeat(32) }) }] : []),
  ];
}
const ask = (org = ORG) => orgBadges({ request: new Request('https://home.test/connect/org-badges?org=' + org, { headers: { authorization: 'Bearer t' } }), env: {} } as never);
const answer = (artifacts: unknown[], over = {}) => Response.json({ owner: ORG, ownerKind: 'org', artifacts, ...over });

beforeEach(() => {
  who.mockReset().mockResolvedValue({ person: PERSON, token: 't', via: 'app', client: 'saltexchange' });
  listing.mockReset();
  verify.mockReset().mockImplementation(async (bundle: { sdJwt: string }) => ({
    type: 'StateRegistrationCredential', statement: 'Listed as ' + bundle.sdJwt, validFrom: '2026-12-09T00:00:00Z', claims: { registrationNumber: '20261310308' },
  }));
});

describe('/connect/org-badges', () => {
  it('admits an app only on its own listed route', async () => {
    who.mockResolvedValue(null);
    expect((await ask()).status).toBe(401);
    expect(who.mock.calls[0]![2]).toEqual({ apps: 'listed', route: 'org-badges' });
    expect(listing).not.toHaveBeenCalled();
  });

  it('reads only the MyOrgWallet folder of the named organization, as the admitted person', async () => {
    listing.mockResolvedValue(answer(stored(1)));
    const body = await (await ask()).json();
    const [{ request }, person] = listing.mock.calls[0]!;
    expect(person).toBe(PERSON);
    expect(Object.fromEntries(new URL(request.url).searchParams)).toEqual({ org: ORG, folder: 'MyOrgWallet' });
    expect(verify.mock.calls[0]![1]).toBe(ORG);
    expect(body).toMatchObject({ ok: true, org: ORG, unverified: 0, other: 0,
      badges: [{ hash: hashOf(1), type: 'StateRegistrationCredential', claims: { registrationNumber: '20261310308' } }] });
  });

  it('passes on the library gate’s refusal', async () => {
    listing.mockResolvedValue(Response.json({ error: 'not a steward of this organization' }, { status: 403 }));
    const res = await ask();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: 'not a steward of this organization' });
  });

  it('refuses a listing for another owner', async () => {
    listing.mockResolvedValue(answer(stored(1), { owner: PERSON, ownerKind: 'person' }));
    expect((await ask()).status).toBe(502);
  });

  it('counts what does not verify and never lists it', async () => {
    verify.mockImplementation(async (bundle: { sdJwt: string }) => {
      if (bundle.sdJwt.startsWith('sd2')) throw new Error('bad signature');
      return { type: 'StateRegistrationCredential', statement: 's', validFrom: 'v', claims: {} };
    });
    const selfIssued = { id: hashOf(4).slice(2), name: hashOf(4) + '.json', folder: 'MyOrgWallet/Credentials', accessPolicy: 'private', bytesB64: b64({ type: ['VerifiableCredential'] }) };
    listing.mockResolvedValue(answer([...stored(1), ...stored(2), ...stored(3, false), selfIssued]));
    const body = await (await ask()).json();
    expect(body.badges.map((b: { hash: string }) => b.hash)).toEqual([hashOf(1)]);
    expect(body).toMatchObject({ unverified: 2, other: 1 });
  });

  it('requires an organization other than the person', async () => {
    expect((await ask(PERSON)).status).toBe(400);
    expect((await ask('nope')).status).toBe(400);
  });
});
