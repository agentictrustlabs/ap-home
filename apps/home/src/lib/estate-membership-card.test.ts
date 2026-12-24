import { describe, expect, it } from 'vitest';
import { membershipCard } from './estate-membership-card';

describe('the membership card', () => {
  it('shows nothing when nothing is held', () => {
    expect(membershipCard(null, 'Hope')).toBeNull();
    expect(membershipCard({ held: false }, 'Hope')).toBeNull();
  });
  it('says Verified and offers the download only for a valid credential', () => {
    const c = membershipCard({ held: true, standing: 'valid', issuer: 'did:web:home.example:a:0x1', validUntil: '2028-01-02T03:04:05.000Z' }, 'Hope')!;
    expect(c).toMatchObject({ title: 'Member of Hope', status: 'Verified', tone: 'good', canExport: true });
    expect(c.lines).toContain('Issued by did:web:home.example:a:0x1');
    expect(c.lines).toContain('Valid until 2028-01-02');
  });
  it('never offers the download, and never says Verified, for any other standing', () => {
    for (const standing of ['suspended', 'revoked', 'expired', 'unknown'] as const) {
      const c = membershipCard({ held: true, standing }, 'Hope')!;
      expect(c.canExport).toBe(false);
      expect(c.status).not.toBe('Verified');
    }
    expect(membershipCard({ held: false, standing: 'unknown' }, 'Hope')).toMatchObject({ status: 'Could not be checked', canExport: false });
  });
});
