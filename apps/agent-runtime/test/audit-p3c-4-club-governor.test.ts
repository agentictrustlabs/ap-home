// Negative twin for audit 2026-12-02 P3c-4: a club's `workspace.governor` pointer (its steward can write any address there)
// sent the roster read to that address — another organization's member list returned to the club. The roster is read
// from the governor only when the governor's own vault names this club as its workspace.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { clubTurn, CLUB_READ_SKILL } from '../src/card-room-club.js';

const CLUB = '0x' + 'c'.repeat(40);
const VICTIM_ORG = '0x' + 'f'.repeat(40);
const MEMBER = '0x' + '1'.repeat(40);
const deps = (governorConfirms: boolean) => {
  const surveyed: string[] = [];
  const d = {
    readRecord: async (subject: string, rt: string) => {
      if (subject === CLUB && rt === 'workspace.governor') return { governedBy: VICTIM_ORG, coordinatedBy: CLUB };
      if (subject === VICTIM_ORG && rt === `workspace:${CLUB}`) return governorConfirms ? { workspace: CLUB, governor: VICTIM_ORG } : null;
      return null;
    },
    writeRecord: async () => ({ ok: true }),
    survey: async (subject: string) => { surveyed.push(subject); return subject === VICTIM_ORG ? [{ recordType: `org.membership:member:${MEMBER}` }] : []; },
    readRecords: async () => ({ [`org.membership:member:${MEMBER}`]: { memberAgent: MEMBER, organizationAgent: VICTIM_ORG } }),
  };
  return { d: d as never, surveyed };
};

describe('a club reads its governor\'s roster only when the governor names the club (audit P3c-4)', () => {
  it('a pointer the governor does not confirm reads nothing of the named organization', async () => {
    const { d, surveyed } = deps(false);
    const out = await clubTurn(d, { caller: CLUB, club: CLUB, skill: CLUB_READ_SKILL, material: { input: {} } });
    expect(surveyed).not.toContain(VICTIM_ORG);
    expect(JSON.stringify(out)).not.toContain(MEMBER);
  });
  it('a governor that names the club as its workspace is read', async () => {
    const { d, surveyed } = deps(true);
    await clubTurn(d, { caller: CLUB, club: CLUB, skill: CLUB_READ_SKILL, material: { input: {} } });
    expect(surveyed).toContain(VICTIM_ORG);
  });
});
