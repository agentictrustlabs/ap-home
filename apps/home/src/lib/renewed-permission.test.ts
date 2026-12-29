import { describe, expect, it } from 'vitest';
import type { DelegationWire } from './delegation';
import { accepted, awaitingRenewal, movedAddresses, stillGiven, underCurrentContracts } from './renewed-permission';
const a = (c: string) => `0x${c.repeat(40)}` as `0x${string}`, word = (x: string) => x.slice(2).padStart(64, '0');
const moved = movedAddresses({ timestampEnforcer: a('A'), allowedTargetsEnforcer: a('2'), delegationManager: a('3'), timelockAdmin: a('0'), only: a('9'), contractsGeneration: 4 }, { timestampEnforcer: a('b'), allowedTargetsEnforcer: a('5'), delegationManager: a('6'), timelockAdmin: a('7') });
const wire = (caveats: Array<{ enforcer: string; terms: string }>) => ({ delegator: a('e'), delegate: a('f'), authority: `0x${'f'.repeat(64)}`, salt: '7', signature: '0x1234', caveats }) as unknown as DelegationWire;
describe('the same permission under contracts that were replaced', () => {
  it('names the new enforcers and the new contracts in its list, and keeps every other term, party and the salt', () => {
    const r = underCurrentContracts(wire([{ enforcer: a('a'), terms: `0x${word('0x5')}` }, { enforcer: a('2'), terms: `0x${word('0x20')}${word(a('3'))}${word(a('8'))}` }, { enforcer: a('d'), terms: '0xabcd' }]), moved)!;
    expect(r.caveats).toEqual([{ enforcer: a('b'), terms: `0x${word('0x5')}` }, { enforcer: a('5'), terms: `0x${word('0x20')}${word(a('6'))}${word(a('8'))}` }, { enforcer: a('d'), terms: '0xabcd' }]);
    expect(r).toMatchObject({ delegator: a('e'), delegate: a('f'), salt: '7', signature: '0x' });
  });
  it('has nothing to do for a permission that names no replaced contract, or on a chain that never moved', () => {
    expect(underCurrentContracts(wire([{ enforcer: a('b'), terms: '0x' }]), moved)).toBeNull();
    expect(underCurrentContracts(wire([{ enforcer: a('a'), terms: '0x' }]), movedAddresses(undefined, {}))).toBeNull();
  });
  it('is not given again when it was withdrawn or has ended, and is saved only when the account accepts it', async () => {
    const window = (end: number) => wire([{ enforcer: a('a'), terms: `0x${word('0x0')}${word(`0x${end.toString(16)}`)}` }]);
    const at = (answer: unknown) => ({ reader: { readContract: async () => { if (answer instanceof Error) throw answer; return answer; } }, chainId: 1, previousManager: a('3'), manager: a('6'), previousTimestamp: a('A'), now: 100 });
    expect(await stillGiven(window(200), at(false))).toBe(true);
    expect(await stillGiven(window(200), at(true))).toBe(false);
    expect(await stillGiven(window(100), at(false))).toBe(false);
    await expect(stillGiven(window(200), at(Error('unread')))).rejects.toThrow('unread');
    expect([await accepted(window(200), at('0x1626ba7e')), await accepted(window(200), at('0xffffffff'))]).toEqual([true, false]);
  });
  it('lists for a device owner only what they can sign for and still means something', async () => {
    const old = wire([{ enforcer: a('a'), terms: '0x' }]), current = wire([{ enforcer: a('b'), terms: '0x' }]), org = a('e'), person = a('1');
    const row = (x: object) => ({ agent: org, relationship: 'steward', stewardshipDelegation: old, ...x });
    const ask = (custodies = true, given = true) => ({ moved, stillGiven: async () => given, custodies: async () => custodies });
    expect(await awaitingRenewal([row({})], person, ask())).toHaveLength(1);
    expect(await awaitingRenewal([row({}), row({ relationship: 'member' }), row({ agent: a('7') }), row({ stewardshipDelegation: current }), row({ stewardshipDelegation: undefined })], person, ask())).toHaveLength(1);
    expect(await awaitingRenewal([row({})], person, ask(false))).toEqual([]);
    expect(await awaitingRenewal([row({})], person, ask(true, false))).toEqual([]);
    // Their own side of a link (a member's consent) is theirs to sign.
    expect(await awaitingRenewal([row({ agent: a('7'), stewardshipDelegation: undefined, membershipDelegation: { ...old, delegator: person } })], person, ask())).toHaveLength(1);
  });
});
