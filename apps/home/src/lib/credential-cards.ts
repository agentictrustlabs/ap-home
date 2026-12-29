// What the Credentials page says on each of a person's three cards: Estate Member, Email Verified, Name Registered
// (Ring 0 spec 465 §5, §6.2.5, §6.3). Pure: the page gives it what the runtime found in this read, and it answers
// in plain words. A credential is said to be issued only when the runtime holds it AND verified it in that read
// (signature, issuer, both status lists). Everything else is "being issued", "needs action" or a named problem.
import type { MembershipView } from '@ap-home/shared/estate-membership';
import type { Display, JourneyView } from '@ap-home/shared/federated-home';

export type CredentialCardKey = 'estate-member' | 'email-verified' | 'name-registered';
/** The card's state, as the `data-state` hook carries it. */
export type CredentialCardState = 'issued' | 'issuer-offline' | 'pending' | 'publishing' | 'needs-action' | 'suspended' | 'revoked' | 'unknown' | 'checking';
export type CredentialCardTone = 'ok' | 'info' | 'warn' | 'danger' | 'neutral';

export interface CredentialCard {
  key: CredentialCardKey;
  /** The credential's name, as the page titles the card. */
  title: string;
  /** What it says, in one sentence. */
  says: string;
  state: CredentialCardState;
  /** The state in words: "Issued", "Being issued…", "Needs action", or the problem. */
  stateLabel: string;
  tone: CredentialCardTone;
  /** "Issued by …", once there is something issued or being issued. */
  issuedBy: string | null;
  /** "Expires …", only for a credential that verified in this read. */
  expires: string | null;
  /** Further plain lines: the kind of check, or what is wrong and what to do. */
  lines: string[];
}

export const CREDENTIAL_CARD_TEST_IDS: Record<CredentialCardKey, string> = {
  'estate-member': 'credential-estate-member',
  'email-verified': 'credential-email-verified',
  'name-registered': 'credential-name-registered',
};
/** Who issues Name Registered, as the page names it (spec 465 D12). */
export const NAME_ISSUER = 'AP Commons naming';
export const FEDERATION_ISSUER = 'the federation';

const STATE_WORDS: Record<CredentialCardState, [string, CredentialCardTone]> = {
  issued: ['Issued', 'ok'], pending: ['Being issued…', 'info'], publishing: ['Issued, being published', 'info'], 'needs-action': ['Needs action', 'warn'],
  suspended: ['Suspended', 'warn'], revoked: ['Revoked', 'danger'], unknown: ['Could not be checked', 'neutral'],
  'issuer-offline': ['Issuance unavailable', 'neutral'], checking: ['Checking…', 'neutral'],
};
const DAY = new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone: 'UTC' });
/** "December 25, 2027", or null for a time that cannot be read. */
export const credentialDay = (iso: string | undefined): string | null =>
  iso && !Number.isNaN(Date.parse(iso)) ? DAY.format(new Date(iso)) : null;

const card = (key: CredentialCardKey, title: string, says: string, state: CredentialCardState,
  rest: { issuedBy?: string | null; expires?: string | null; lines?: string[] } = {}): CredentialCard => ({
  key, title, says, state, stateLabel: STATE_WORDS[state][0], tone: STATE_WORDS[state][1],
  issuedBy: rest.issuedBy ?? null, expires: rest.expires ?? null, lines: rest.lines ?? [],
});

/** Why the estate's own credentials could not be read at all (estate-credentials-client.ts). */
export type EstateBlock = 'renew-grant' | 'unavailable';
const BLOCKED: Record<EstateBlock, string> = {
  'renew-grant': 'Your credentials are kept in your vault. Allow Home to use your vault again to see this one.',
  unavailable: 'This could not be read just now. Nothing is assumed from it until it can be.',
};

/**
 * One of the estate's own credentials: a `MembershipView` in the page's words. `what` is the per-type copy.
 * `view` is null when the read gave none; `block` says the whole read was refused.
 */
function estateCard(key: CredentialCardKey, title: string, view: MembershipView | null, estate: string, block: EstateBlock | null, what: {
  says: string; pending: string; publishing: string; none: string; expired: string; check?: string; issuanceUnavailable?: boolean;
}): CredentialCard {
  const by = `Issued by ${estate}`;
  if (block || !view) return card(key, title, what.says, 'unknown', { lines: [BLOCKED[block ?? 'unavailable']] });
  const until = credentialDay(view.validUntil);
  if (view.held && view.standing === 'valid')
    return card(key, title, what.says, 'issued', { issuedBy: by, expires: until ? `Expires ${until}` : null, lines: what.check ? [what.check] : [] });
  // Asked for, signed, and waiting for the estate to publish its record of it. Not held, so not shown as issued.
  // Signed by the estate and waiting for delivery under its published status (spec 466 L8): said as it is. It is
  // not held, not shown as valid, and cannot be downloaded or used until it arrives.
  if (view.pending && !view.held && view.signed) return card(key, title, what.says, 'publishing', { issuedBy: by, lines: [what.publishing] });
  if (view.pending && !view.held) return card(key, title, what.says, 'pending', { issuedBy: by, lines: [what.pending] });
  if (what.issuanceUnavailable && !view.held && !view.standing)
    return card(key, title, what.says, 'issuer-offline', { lines: [
      'Your vault has no copy of this credential. The estate needs to finish setting up its issuer. Signing in again will not issue it.',
    ] });
  if (!view.held && !view.standing) return card(key, title, what.says, 'needs-action', { lines: [what.none] });
  if (view.standing === 'expired')
    return card(key, title, what.says, 'needs-action', { issuedBy: by, lines: [`${until ? `This ended on ${until}` : 'This has ended'}. ${what.expired}`] });
  if (view.standing === 'suspended')
    return card(key, title, what.says, 'suspended', { issuedBy: by, lines: [`${estate} has suspended this. It can be reinstated.`] });
  if (view.standing === 'revoked')
    return card(key, title, what.says, 'revoked', { issuedBy: by, lines: [`${estate} has revoked this. It cannot be used again.`] });
  return card(key, title, what.says, 'unknown', { issuedBy: view.held ? by : null,
    lines: [view.held ? `${estate}’s public record could not be checked just now. This is not treated as valid until it can be.` : BLOCKED.unavailable] });
}

export function estateMemberCard(view: MembershipView | null, estate: string, block: EstateBlock | null = null, issuanceUnavailable = false): CredentialCard {
  return estateCard('estate-member', 'Estate Member', view, estate, block, {
    issuanceUnavailable,
    says: `You are a member of ${estate}.`,
    pending: `${estate} is checking and signing this now. This page checks again by itself.`,
    publishing: `${estate} has signed this. It is yours to use once ${estate}’s public record of it is confirmed, usually within a minute or two. This page checks again by itself.`,
    none: `${estate} has not issued this yet. You can ask again.`,
    expired: 'Ask again to get a new one.',
  });
}

/** Email Verified as this estate observed it. `emailOffered` false is the caller's case: see `federationEmailCard`. */
export function estateEmailCard(view: MembershipView | null, estate: string, block: EstateBlock | null = null, issuanceUnavailable = false): CredentialCard {
  return estateCard('email-verified', 'Email Verified', view, estate, block, {
    issuanceUnavailable,
    says: 'You control an email address. The credential does not contain the address.',
    pending: `${estate} is checking and signing this now. This page checks again by itself.`,
    publishing: `${estate} has signed this. It is yours to use once ${estate}’s public record of it is confirmed, usually within a minute or two. This page checks again by itself.`,
    none: 'Your sign-in did not include an email code in the last five minutes. Verify your email to get this.',
    expired: 'Verify your email to get a new one.',
    check: 'Checked by this estate when you signed in.',
  });
}

/** Name Registered where the estate attests its own chain's registry. `agentName` is the name the agent goes by now. */
export function estateNameCard(view: MembershipView, estate: string, agentName?: string): CredentialCard {
  const name = view.name ?? agentName;
  return estateCard('name-registered', 'Name Registered', view, estate, null, {
    says: name ? `Your agent owns the name ${name}.` : 'This credential confirms that your agent owns its name.',
    pending: `${estate} is checking and signing this now. This page checks again by itself.`,
    publishing: `${estate} has signed this. It is yours to use once ${estate}’s public record of it is confirmed, usually within a minute or two. This page checks again by itself.`,
    none: agentName ? `${estate} has not issued this yet. You can ask again.` : 'Choose a name for your agent to get this.',
    expired: 'Ask again to get a new one.',
  });
}

const FEDERATION_STATE: Record<Display, CredentialCardState> = {
  valid: 'issued', offered: 'needs-action', none: 'needs-action', declined: 'needs-action',
  suspended: 'suspended', revoked: 'revoked', unknown: 'unknown',
};

/** Email Verified on an estate that does not issue it: the federation's independent check is the only one. */
export function federationEmailCard(view: JourneyView | null, loading = false): CredentialCard {
  const says = 'You control an email address. The credential does not contain the address.';
  if (!view && loading) return card('email-verified', 'Email Verified', says, 'checking');
  if (!view) return card('email-verified', 'Email Verified', says, 'unknown', { lines: [BLOCKED.unavailable] });
  const state = FEDERATION_STATE[view.email];
  const until = credentialDay(view.emailValidUntil);
  return card('email-verified', 'Email Verified', says, state, {
    issuedBy: view.email === 'none' || view.email === 'declined' ? null : `Issued by ${FEDERATION_ISSUER}`,
    expires: state === 'issued' && until ? `Expires ${until}` : null,
    lines: state === 'issued' ? ['Checked by the federation with a code sent to your address.']
      : view.email === 'offered' ? ['The federation has checked your address. Save the credential to finish.']
      : state === 'needs-action' ? ['Verify an email address with the federation to get this.']
      : state === 'unknown' ? ['The federation’s public record could not be checked just now.'] : [],
  });
}

/** The second line of the Email Verified card: the federation's independent check, only while it is held. */
export function independentEmailLine(view: JourneyView | null): string | null {
  if (!view || view.email === 'none' || view.email === 'declined' || view.email === 'offered') return null;
  const until = credentialDay(view.emailValidUntil);
  if (view.email === 'valid') return `Also checked independently by ${FEDERATION_ISSUER}.${until ? ` Expires ${until}.` : ''}`;
  return view.email === 'suspended' ? `The independent check by ${FEDERATION_ISSUER} is suspended.`
    : view.email === 'revoked' ? `The independent check by ${FEDERATION_ISSUER} was revoked.`
    : `The independent check by ${FEDERATION_ISSUER} could not be verified just now.`;
}

/**
 * Name Registered, from the federation ceremony's view. `name` is the name the agent presents or is registering.
 * `working` is true while this page is confirming a name with the issuer. `available` false means this Home
 * cannot ask the naming issuer at all.
 */
export function nameRegisteredCard(view: JourneyView | null, o: { name?: string | undefined; claimedName?: string | undefined; working?: boolean; available?: boolean; loading?: boolean } = {}): CredentialCard {
  const recorded = view?.enrolment?.name ?? view?.purchase?.quote.name;
  const named = recorded ?? o.claimedName ?? o.name;
  const confirmed = view?.name === 'valid' ? recorded ?? o.claimedName : o.claimedName;
  const says = confirmed ? `Your agent owns ${confirmed} on AP Commons.` : 'This credential confirms ownership of a .me name on AP Commons.';
  const by = `Issued by ${NAME_ISSUER}`;
  const k = 'name-registered', title = 'Name Registered';
  if (o.available === false) return card(k, title, says, 'issuer-offline', {
    lines: [confirmed ? 'Your registration is complete. This Home cannot request the credential yet. You do not need to register again.'
      : 'This Home cannot request the credential yet. You can check your registration in Naming.'],
  });
  if (!view && o.loading) return card(k, title, says, 'checking');
  if (!view) return card(k, title, says, 'unknown', { lines: [BLOCKED.unavailable] });
  const until = credentialDay(view.nameValidUntil);
  if (view.name === 'valid') return card(k, title, says, 'issued', { issuedBy: by, expires: until ? `Expires ${until}` : null });
  if (view.name === 'suspended') return card(k, title, says, 'suspended', { issuedBy: by, lines: [`${NAME_ISSUER} has suspended this.`] });
  if (view.name === 'revoked') return card(k, title, says, 'revoked', { issuedBy: by, lines: [`${NAME_ISSUER} has revoked this.`] });
  if (view.name === 'unknown') return card(k, title, says, 'unknown', { issuedBy: by, lines: [`${NAME_ISSUER}’s public record could not be checked just now. This is not treated as valid until it can be.`] });
  // Not held. Being confirmed by the issuer, or waiting on the person.
  const confirming = o.working || view.purchase?.state === 'pending' || view.purchase?.state === 'settled' ||
    (view.name === 'none' && view.enrolment?.state === 'pending');
  if (confirming) return card(k, title, says, 'pending', { issuedBy: by,
    lines: [`${NAME_ISSUER} is confirming ${named ?? 'your name'}. This can take a minute.`] });
  if (view.name === 'offered') return card(k, title, says, 'needs-action', { issuedBy: by, lines: ['Ready to save in your vault.'] });
  return card(k, title, says, 'needs-action', { lines: [named ? `Get the credential for ${named}.` : 'Choose your name to get this.'] });
}
