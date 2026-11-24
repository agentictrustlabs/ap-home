// Spec 400 W2 (B4) — an organization's grants screen lists the app read grant it issued at connect (Gather's
// `org → workspace` listing read, whitelabel `org_read_grant`), which lives on the steward's org link, not the org's object.
import { describe, expect, it, vi } from 'vitest';
import type { Hex } from '@agenticprimitives/types';
import { ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { orgReadGrantRows, wireDigest } from './org-app-grants';
import type { DelegationWire } from '../lib/delegation';

const ORG = '0xd6f7b79ae8b067d15995d55d374d69563c761f2d';
const OTHER_ORG = '0x2222222222222222222222222222222222222222';
const WORKSPACE = '0x71a0fb9f1a26c04d8e39abd8550f8fd45b3929be';
const wire = (delegator: string, salt = '7'): DelegationWire => ({ delegator: delegator as never, delegate: WORKSPACE as never, authority: ROOT_AUTHORITY as Hex, caveats: [], salt, signature: '0x03' as Hex });

describe('orgReadGrantRows — the org → app-workspace read grant on the steward\'s link', () => {
  it('lists Gather\'s listing read as an app row, named for the app, carrying its wire', async () => {
    const w = wire(ORG);
    const rows = await orgReadGrantRows([{ orgAgent: ORG, requestedBy: 'gather-app', readGrantDelegation: w, createdAt: 1_760_000_000_000 }], ORG.toUpperCase().replace('0X', '0x'), async () => false);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'app', holder: WORKSPACE, holderName: 'Gather27 workspace', revoked: false, source: 'org_read_grant:gather-app', digest: wireDigest(w) });
    expect(rows[0]!.what).toContain('vault:gather27:listing');
    expect(rows[0]!.wire).toBe(w);
  });
  it('says revoked when the chain says so, and says it could not ask when the chain does not answer', async () => {
    const revoked = await orgReadGrantRows([{ orgAgent: ORG, requestedBy: 'gather-app', readGrantDelegation: wire(ORG) }], ORG, async () => true);
    expect(revoked[0]!.revoked).toBe(true);
    const unknown = await orgReadGrantRows([{ orgAgent: ORG, requestedBy: 'gather-app', readGrantDelegation: wire(ORG) }], ORG, async () => null);
    expect(unknown[0]!.revoked).toBe(false);
    expect(unknown[0]!.what).toContain('could not be asked');
  });
  it('ignores other orgs\' links, links with no read grant, and a wire some other agent issued', async () => {
    const rows = await orgReadGrantRows([
      { orgAgent: OTHER_ORG, requestedBy: 'gather-app', readGrantDelegation: wire(OTHER_ORG) },
      { orgAgent: ORG, requestedBy: 'gather-app', readGrantDelegation: null },
      { orgAgent: ORG, requestedBy: 'gather-app', readGrantDelegation: wire(OTHER_ORG) },
    ], ORG, async () => false);
    expect(rows).toEqual([]);
  });
  it('one row per distinct grant', async () => {
    const revokedOf = vi.fn(async () => false);
    const rows = await orgReadGrantRows([
      { orgAgent: ORG, requestedBy: 'gather-app', readGrantDelegation: wire(ORG, '7') },
      { orgAgent: ORG, requestedBy: 'gather-app', readGrantDelegation: wire(ORG, '7') },
      { orgAgent: ORG, requestedBy: 'gather-app', readGrantDelegation: wire(ORG, '8') },
    ], ORG, revokedOf);
    expect(rows).toHaveLength(2);
  });
});
