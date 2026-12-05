// AIMS M4 gate, runtime half (spec 450 §8.1; table `@ap-home/shared/credential-lifetimes`). The grants this runtime
// derives for a mandate — a friendship grant, an organization's invite grant — are built with their REAL builders and
// their bound read off the minted grant's timestamp caveat. Both are over the profile today (no renewal is built; an
// owner decision), and the table says so: the gate pins today's maximum so a longer one fails, and records that the
// profile's 90 d / 30 d would refuse them.
import { describe, it, expect } from 'vitest';
import { decodeTimestampTerms } from '@agenticprimitives/delegation';
import type { Address, Hex } from 'viem';
import { CREDENTIAL_LIFETIMES, judgeLifetime } from '@ap-home/shared/credential-lifetimes';
import { friendGrantFor } from '../src/friend-offers.js';
import { inviteGrantForRequirement } from '../src/harness-run.js';

const TS = '0x00000000000000000000000000000000000000a1' as Address;
const VAL = '0x00000000000000000000000000000000000000a2' as Address;
const ALICE = '0x0000000000000000000000000000000000000a11' as Address;
const EVE = '0x0000000000000000000000000000000000000e5e' as Address;
const AFTER = 1_800_000_000;
const D = 86_400;

describe('M4 — runtime-derived grants mint within their lifetime rows', () => {
  it('the friendship grant (real builder): its timestamp caveat bounds it within the row; the profile\'s 90 d would refuse it', () => {
    const g = friendGrantFor({ env: { CHAIN_ID: '34348', DELEGATION_MANAGER: '0x00000000000000000000000000000000000000dd' }, enforcers: { timestamp: TS, value: VAL }, vaultServerId: 'demo-mcp' } as never, ALICE, EVE, { intentDigest: `0x${'1'.repeat(64)}`, validAfter: AFTER }, 's0');
    const ts = g.grant.caveats.find((c) => c.enforcer === TS)!;
    const bound = Number(decodeTimestampTerms(ts.terms as Hex).validUntil) - AFTER;
    expect(judgeLifetime('friendship-grant', bound)).toEqual({ ok: true });
    const row = CREDENTIAL_LIFETIMES.find((c) => c.id === 'friendship-grant')!;
    expect(row.overProfile, 'an over-profile class names its owner decision').toBeTruthy();
    expect(bound > (row.profileMaxSeconds as number)).toBe(true);
  });
  it('the invite grant (real derivation): within its row; NEGATIVE TWIN — judged under a 30-day row it fails', () => {
    const env = { CHAIN_ID: '34348', DELEGATION_MANAGER: '0x00000000000000000000000000000000000000dd', TIMESTAMP_ENFORCER: TS, VALUE_ENFORCER: VAL, ALLOWED_TARGETS_ENFORCER: TS, ALLOWED_METHODS_ENFORCER: TS, DIGEST_BINDING_ENFORCER: TS, PAYMENT_ENFORCER: TS } as never;
    const g = inviteGrantForRequirement(env, { intentDigest: `0x${'2'.repeat(64)}`, validAfter: AFTER }, ALICE, EVE, 's0');
    const bound = g.validUntil - AFTER;
    expect(judgeLifetime('invite-grant', bound)).toEqual({ ok: true });
    expect(judgeLifetime('read-grant', bound).ok).toBe(false); // the 30-day class
  });
  it('a class that is not in the table is refused, never assumed', () => {
    expect(judgeLifetime('no-such-class', 60).ok).toBe(false);
    for (const invalid of [0, -1, NaN, Infinity, 0.5]) expect(judgeLifetime('home-session', invalid).ok).toBe(false);
    expect(judgeLifetime('mandate', 60).ok).toBe(false); // single-use is never a timed bound
  });
  it('every row says how it is renewed or why it is over the profile', () => {
    for (const c of CREDENTIAL_LIFETIMES) {
      const over = typeof c.maxSeconds === 'number' && typeof c.profileMaxSeconds === 'number' && c.maxSeconds > c.profileMaxSeconds;
      if (over) expect(c.overProfile, c.id).toBeTruthy();
      else expect(c.overProfile, `${c.id} is within the profile and must not claim otherwise`).toBeUndefined();
    }
  });
});
