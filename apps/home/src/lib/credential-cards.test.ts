import { describe, expect, it } from 'vitest';
import type { JourneyView } from '@ap-home/shared/federated-home';
import {
  CREDENTIAL_CARD_TEST_IDS, credentialDay, estateEmailCard, estateMemberCard, estateNameCard, federationEmailCard, independentEmailLine, nameRegisteredCard,
} from './credential-cards';

const valid = { held: true, standing: 'valid' as const, issuer: 'did:web:home.example:a:0x1', validFrom: '2026-12-25T10:00:00.000Z', validUntil: '2027-12-25T10:00:00.000Z' };
const journey = (over: Partial<JourneyView> = {}): JourneyView =>
  ({ email: 'none', name: 'none', member: 'none', connected: false, connection: 'none', protectedNaming: false, ...over });

describe('the Estate Member card', () => {
  it('says Issued, who issued it and when it expires, only for a credential that verified', () => {
    expect(estateMemberCard(valid, 'Hope')).toEqual({
      key: 'estate-member', title: 'Estate Member', says: 'You are a member of Hope.', state: 'issued', stateLabel: 'Issued', tone: 'ok',
      issuedBy: 'Issued by Hope', expires: 'Expires December 25, 2027', lines: [],
    });
  });
  it('names the estate as the issuer, never its identifier', () => {
    expect(JSON.stringify(estateMemberCard(valid, 'Hope'))).not.toContain('did:web');
  });
  it('is Being issued while the estate has not delivered it, and never Issued for anything not held', () => {
    const pending = estateMemberCard({ held: false, pending: true }, 'Hope');
    expect(pending).toMatchObject({ state: 'pending', stateLabel: 'Being issued…', issuedBy: 'Issued by Hope', expires: null });
    expect(pending.lines).toEqual(['Hope is checking and signing this now. This page checks again by itself.']);
    // Signed and waiting for the estate's public record (spec 466 L8): said as it is, and still not Issued or held.
    const publishing = estateMemberCard({ held: false, pending: true, signed: true }, 'Hope');
    expect(publishing).toMatchObject({ state: 'publishing', stateLabel: 'Issued, being published', issuedBy: 'Issued by Hope', expires: null });
    expect(publishing.lines[0]).toContain('once Hope’s public record of it is confirmed');
    // `signed` without `pending`, or beside a held credential, changes nothing.
    expect(estateMemberCard({ held: false, signed: true } as never, 'Hope').state).toBe('needs-action');
    // A view that claims a standing without a held credential is never shown as issued.
    for (const view of [{ held: false }, { held: false, pending: true as const }, { held: false, standing: 'valid' as const }, { held: false, standing: 'unknown' as const }])
      expect(estateMemberCard(view, 'Hope').state).not.toBe('issued');
  });
  it('needs action when nothing is held and nothing is pending, and when it has expired', () => {
    expect(estateMemberCard({ held: false }, 'Hope')).toMatchObject({ state: 'needs-action', stateLabel: 'Needs action', issuedBy: null,
      lines: ['Hope has not issued this yet. You can ask again.'] });
    expect(estateMemberCard({ held: true, standing: 'expired', validUntil: '2026-01-02T03:04:05.000Z' }, 'Hope')).toMatchObject({ state: 'needs-action',
      lines: ['This ended on January 2, 2026. Ask again to get a new one.'] });
  });
  it('never says Issued, and shows no expiry, for any other standing', () => {
    for (const [standing, state, label] of [['suspended', 'suspended', 'Suspended'], ['revoked', 'revoked', 'Revoked'], ['unknown', 'unknown', 'Could not be checked']] as const) {
      const c = estateMemberCard({ held: true, standing, validUntil: '2027-12-25T10:00:00.000Z' }, 'Hope');
      expect(c).toMatchObject({ state, stateLabel: label, expires: null });
    }
    expect(estateMemberCard(null, 'Hope')).toMatchObject({ state: 'unknown', stateLabel: 'Could not be checked' });
    expect(estateMemberCard(null, 'Hope', 'renew-grant').lines).toEqual(['Your credentials are kept in your vault. Allow Home to use your vault again to see this one.']);
  });
});

describe('the Email Verified card', () => {
  it('names the estate and the kind of check, and expires thirty days on', () => {
    expect(estateEmailCard({ ...valid, validUntil: '2027-01-24T10:00:00.000Z' }, 'Hope')).toEqual({
      key: 'email-verified', title: 'Email Verified', says: 'You control an email address. The credential does not contain the address.',
      state: 'issued', stateLabel: 'Issued', tone: 'ok', issuedBy: 'Issued by Hope', expires: 'Expires January 24, 2027',
      lines: ['Checked by this estate when you signed in.'],
    });
  });
  it('needs action with no receipt: a passkey sign-in, or five minutes gone', () => {
    expect(estateEmailCard({ held: false }, 'Hope')).toMatchObject({ state: 'needs-action', stateLabel: 'Needs action', issuedBy: null, expires: null,
      lines: ['Your sign-in did not include an email code in the last five minutes. Verify your email to get this.'] });
    expect(estateEmailCard({ held: true, standing: 'expired' }, 'Hope').lines).toEqual(['This has ended. Verify your email to get a new one.']);
  });
  it('is Being issued while pending, with no expiry and no claim about the check', () => {
    const c = estateEmailCard({ held: false, pending: true }, 'Hope');
    expect(c).toMatchObject({ state: 'pending', stateLabel: 'Being issued…', expires: null });
    expect(c.lines.join(' ')).not.toContain('Checked by this estate');
  });
  it('shows the federation’s independent check as a second line only while it is held', () => {
    expect(independentEmailLine(null)).toBeNull();
    for (const email of ['none', 'offered', 'declined'] as const) expect(independentEmailLine(journey({ email }))).toBeNull();
    expect(independentEmailLine(journey({ email: 'valid', emailValidUntil: '2026-12-26T10:00:00.000Z' }))).toBe('Also checked independently by the federation. Expires December 26, 2026.');
    expect(independentEmailLine(journey({ email: 'valid' }))).toBe('Also checked independently by the federation.');
    expect(independentEmailLine(journey({ email: 'revoked' }))).toBe('The independent check by the federation was revoked.');
  });
  it('on an estate that does not issue it, is the federation’s card', () => {
    expect(federationEmailCard(journey({ email: 'valid', emailValidUntil: '2026-12-26T10:00:00.000Z' }))).toMatchObject({ state: 'issued',
      issuedBy: 'Issued by the federation', expires: 'Expires December 26, 2026', lines: ['Checked by the federation with a code sent to your address.'] });
    expect(federationEmailCard(journey())).toMatchObject({ state: 'needs-action', issuedBy: null });
    expect(federationEmailCard(null, true)).toMatchObject({ state: 'checking', stateLabel: 'Checking…' });
  });
});

describe('the Name Registered card', () => {
  it('is issued by AP Commons naming and says the name', () => {
    expect(nameRegisteredCard(journey({ name: 'valid', nameValidUntil: '2027-01-24T00:00:00.000Z', enrolment: { name: 'sample.me', state: 'recorded' } }))).toEqual({
      key: 'name-registered', title: 'Name Registered', says: 'Your agent owns sample.me on AP Commons.', state: 'issued', stateLabel: 'Issued', tone: 'ok',
      issuedBy: 'Issued by AP Commons naming', expires: 'Expires January 24, 2027', lines: [],
    });
  });
  it('needs action with no name, is being issued while the issuer confirms, and needs action when ready to save', () => {
    expect(nameRegisteredCard(journey({ nameEnrolment: true }))).toMatchObject({ state: 'needs-action', says: 'This credential confirms ownership of a .me name on AP Commons.', lines: ['Choose your name to get this.'] });
    expect(nameRegisteredCard(journey({ nameEnrolment: true }), { name: 'sample.me' }).lines).toEqual(['Get the credential for sample.me.']);
    expect(nameRegisteredCard(journey({ enrolment: { name: 'sample.me', state: 'pending' } }))).toMatchObject({ state: 'pending', stateLabel: 'Being issued…',
      lines: ['AP Commons naming is confirming sample.me. This can take a minute.'] });
    expect(nameRegisteredCard(journey(), { working: true }).state).toBe('pending');
    expect(nameRegisteredCard(journey({ name: 'offered', enrolment: { name: 'sample.me', state: 'recorded' } }))).toMatchObject({ state: 'needs-action', lines: ['Ready to save in your vault.'] });
  });
  it('does not depend on any member or email credential from the federation', () => {
    const without = nameRegisteredCard(journey({ nameEnrolment: true, mailboxGrantRequired: true }));
    const withBoth = nameRegisteredCard(journey({ nameEnrolment: true, member: 'valid', email: 'valid' }));
    expect(without).toEqual(withBoth);
  });
  it('says so when it cannot be read, is loading, or is not available here', () => {
    expect(nameRegisteredCard(null)).toMatchObject({ state: 'unknown' });
    expect(nameRegisteredCard(null, { loading: true })).toMatchObject({ state: 'checking' });
    const off = nameRegisteredCard(null, { available: false, name: 'unconfirmed.me' });
    expect(off.state).toBe('issuer-offline');
    expect(off.says).not.toContain('unconfirmed.me');
    expect(nameRegisteredCard(null, { available: false, claimedName: 'current.me' })).toMatchObject({
      state: 'issuer-offline', says: 'Your agent owns current.me on AP Commons.', issuedBy: null, expires: null,
    });
    expect(nameRegisteredCard(journey({ name: 'unknown' })).expires).toBeNull();
  });
});

describe('the hooks a browser test uses', () => {
  it('are stable', () => {
    expect(CREDENTIAL_CARD_TEST_IDS).toEqual({ 'estate-member': 'credential-estate-member', 'email-verified': 'credential-email-verified', 'name-registered': 'credential-name-registered' });
  });
  it('writes a day the same way everywhere', () => {
    expect(credentialDay('2027-12-25T23:59:59.000Z')).toBe('December 25, 2027');
    expect(credentialDay('soon')).toBeNull();
    expect(credentialDay(undefined)).toBeNull();
  });
});

it('does not ask the person to prove their email again while the issuer is unavailable', () => {
  for (const render of [estateMemberCard, estateEmailCard]) {
    expect(render({ held: false }, 'Hope', null, true).state).toBe('issuer-offline');
    expect(render(valid, 'Hope', null, true).state).toBe('issued');
    expect(render({ held: false, pending: true }, 'Hope', null, true).state).toBe('pending');
  }
});

describe('Name Registered from the estate itself', () => {
  it('names the credential’s own name and the estate as its issuer', () => {
    const card = estateNameCard({ held: true, standing: 'valid', validFrom: '2026-12-28T00:00:00Z', validUntil: '2027-01-04T00:00:00Z', name: 'ruth-2.me' }, 'Hope', 'later.me');
    expect(card).toMatchObject({ title: 'Name Registered', state: 'issued', says: 'Your agent owns the name ruth-2.me.' });
    expect(JSON.stringify(card)).toContain('Hope');
    expect(JSON.stringify(card)).not.toContain('AP Commons');
  });
  it('asks an agent with no name to choose one, and lets a named agent ask again', () => {
    expect(JSON.stringify(estateNameCard({ held: false }, 'Hope'))).toContain('Choose a name');
    expect(JSON.stringify(estateNameCard({ held: false }, 'Hope', 'ruth-2.me'))).toContain('ask again');
  });
});
