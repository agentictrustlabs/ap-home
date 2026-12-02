// The one "may this actor act for this account" predicate (stands-for.ts; HOME-integration review item 1): its three
// clauses, that a presented stewardship wire and a held one mean the same thing, the one chartered hop, and that a
// session's credential is the one the Home names (custody-grade only).
import { describe, it, expect } from 'vitest';
import { mayActFor, sessionCredentialOf, stewardshipOver, type MayActForDeps } from '../src/stands-for.js';

const ORG = '0x2222222222222222222222222222222222222222';
const TEAM = '0x5555555555555555555555555555555555555555';
const PERSON = '0x3333333333333333333333333333333333333333';
const OTHER = '0x6666666666666666666666666666666666666666';
const PK = '0x' + 'a1'.repeat(32);
const EOA = '0x' + '5a'.repeat(20);
const wire = (from: string, to: string) => ({ delegator: from, delegate: to, sig: `${from}->${to}` });

function deps(o: { custody?: string[]; links?: Record<string, unknown>; valid?: string[] } = {}): MayActForDeps {
  const valid = new Set(o.valid ?? []);
  return {
    isCustodian: async (a, c) => (o.custody ?? []).includes(`${a}:${c}`.toLowerCase()),
    hasPasskey: async (a, d) => (o.custody ?? []).includes(`${a}:${d}`.toLowerCase()),
    stewardship: {
      readSubjectRecord: async (p, rt) => (rt === 'relationships.data' ? o.links?.[p] ?? null : null),
      verifyStewardship: async ({ org, person, wire: w }) => {
        const x = w as { delegator: string; delegate: string; sig: string };
        return x.delegator === org && x.delegate === person && valid.has(x.sig);
      },
    },
  };
}

describe('mayActFor', () => {
  it('self; custody by passkey or EOA (never by an agent address); otherwise no', async () => {
    const d = deps({ custody: [`${ORG}:${PK}`, `${ORG}:${EOA}`] });
    expect((await mayActFor(d, { sa: ORG }, ORG)).ok).toBe(true);
    expect(await mayActFor(d, { sa: PERSON, credential: { kind: 'passkey', digest: PK } }, ORG)).toMatchObject({ ok: true, by: 'custody' });
    expect(await mayActFor(d, { sa: PERSON, credential: { kind: 'eoa', address: EOA } }, ORG)).toMatchObject({ ok: true, by: 'custody' });
    expect((await mayActFor(d, { sa: PERSON, credential: { kind: 'eoa', address: EOA } }, OTHER)).ok).toBe(false);
    expect((await mayActFor(deps({ custody: [`${ORG}:${PERSON}`] }), { sa: PERSON }, ORG)).ok).toBe(false);
  });
  it('stewardship means the same whether the wire is presented or held; an unverified wire is nothing either way', async () => {
    const w = wire(ORG, PERSON);
    const held = deps({ valid: [w.sig], links: { [PERSON]: { orgs: { [ORG]: { relationship: 'steward', stewardshipDelegation: w } } } } });
    expect(await mayActFor(held, { sa: PERSON }, ORG)).toMatchObject({ ok: true, by: 'steward' });
    expect(await mayActFor(deps({ valid: [w.sig] }), { sa: PERSON }, ORG, [w])).toMatchObject({ ok: true, by: 'steward' });
    expect((await mayActFor(deps({ links: { [PERSON]: { orgs: { [ORG]: { relationship: 'steward', stewardshipDelegation: w } } } } }), { sa: PERSON }, ORG)).ok).toBe(false);
    expect((await mayActFor(deps(), { sa: PERSON }, ORG, [w])).ok).toBe(false);
  });
  it('one chartered hop: a steward of the organization stewards the team it chartered; not two hops', async () => {
    const charter = wire(TEAM, ORG); const steward = wire(ORG, PERSON);
    const links = { [PERSON]: { orgs: { [ORG]: { relationship: 'steward', stewardshipDelegation: steward }, [TEAM]: { relationship: 'member', parent: ORG, stewardshipDelegation: charter } } } };
    expect((await stewardshipOver(deps({ valid: [charter.sig, steward.sig], links }).stewardship, PERSON, TEAM)).steward).toBe(true);
    expect((await stewardshipOver(deps({ valid: [steward.sig], links }).stewardship, PERSON, TEAM)).steward).toBe(false);
    expect((await stewardshipOver(deps({ valid: [charter.sig], links }).stewardship, PERSON, TEAM)).steward).toBe(false);
  });
});

describe('sessionCredentialOf — the credential the Home names', () => {
  it('passkey digest, wallet EOA, key-service C_sub; nothing for a login-grade session', async () => {
    expect(await sessionCredentialOf({ kind: 'passkey', id: PK, role: 'custody-grade' })).toEqual({ kind: 'passkey', digest: PK });
    expect(await sessionCredentialOf({ kind: 'siwe-eoa', id: EOA, role: 'custody-grade' })).toEqual({ kind: 'eoa', address: EOA });
    expect(await sessionCredentialOf({ kind: 'oidc', id: 'https://accounts.google.com#1', role: 'custody-grade' }, async () => EOA as `0x${string}`)).toEqual({ kind: 'eoa', address: EOA });
    expect(await sessionCredentialOf({ kind: 'oidc', id: 'https://accounts.google.com#1', role: 'login-grade' }, async () => EOA as `0x${string}`)).toBeNull();
    expect(await sessionCredentialOf({ kind: 'passkey', id: 'cred', role: 'custody-grade' })).toBeNull();
  });
});
