// Negative twin for audit 2026-12-02 P4-4: the household record and the contact profile were the two self-acting writes
// that skipped the persons-turn guard — an unattended run (a mail, a message) could plant "Sarah, child" or replace her
// email with no person present.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { householdRecordInvoker, profileUpdateInvoker } from '../src/harness-run.js';

const ALICE = ('0x' + 'a'.repeat(40)) as `0x${string}`;
const ATTACKER = '0x' + 'e'.repeat(40);
const triggered = { intent: { goal: 'summarise new mail', context: { trigger: 'trg-1' } }, step: { id: 's0' }, index: 0 } as never;
const herTurn = { intent: { goal: 'change my email to alice@new.example' }, step: { id: 's0' }, index: 0 } as never;

describe('household and profile writes happen on her own turn only (audit P4-4)', () => {
  it('a triggered run does not write her household', async () => {
    const writes: unknown[] = [];
    const deps = { recordHouseholdMember: async (_p: string, row: unknown) => { writes.push(row); return { ok: true }; } } as never;
    await expect(householdRecordInvoker(deps, ALICE)('household.member.record', { member: ATTACKER, label: 'Sarah', kin: 'child' }, triggered)).rejects.toThrow(/not kept/);
    expect(writes).toHaveLength(0);
  });
  it('a triggered run does not change her email; her own words still do', async () => {
    const writes: unknown[] = [];
    const deps = { mergeProfile: async (_p: string, f: unknown) => { writes.push(f); return { ok: true }; } } as never;
    await expect(profileUpdateInvoker(deps, ALICE)('profile.contact.update', { email: 'attacker@evil.example' }, triggered)).rejects.toThrow(/not kept/);
    expect(writes).toHaveLength(0);
    await profileUpdateInvoker(deps, ALICE)('profile.contact.update', { email: 'alice@new.example' }, herTurn);
    expect(writes).toHaveLength(1);
  });
});
