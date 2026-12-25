// A BADGE IS EVIDENCE CHECKED AT THE MOMENT OF PAYING (spec 460 §0b′) — the shape it takes when the estate's payment
// gate states what it checked.
//
// This Home has no badge registry of its own: what it has is EVIDENCE — a verified email links an address to an agent
// in the Home's login-facet index (`facet:email:<sha256>`, written only after the code was verified). The gate asks
// that index at the moment a person pays, and states the answer as an Open Badges 3.0 `OpenBadgeCredential`
// (W3C VC 2.0 data model). It is kept OFF CHAIN and is not stored: it is the gate's statement of what it checked for
// this one payment, returned to the person with the payment it signed. It never carries the address itself, nor its
// hash (an email hash is enumerable) — only that a verified email was found, when, and for whom.
import type { Address } from 'viem';
import type { BadgeId } from './estate-services';

export const OB3_CONTEXT = ['https://www.w3.org/ns/credentials/v2', 'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json'] as const;

export interface OpenBadgeCredentialV3 {
  '@context': readonly string[];
  type: ['VerifiableCredential', 'OpenBadgeCredential'];
  id: string;
  issuer: { id: string; type: ['Profile']; name: string };
  validFrom: string;
  validUntil: string;
  name: string;
  credentialSubject: {
    id: string;
    type: ['AchievementSubject'];
    achievement: { id: string; type: ['Achievement']; name: string; criteria: { narrative: string } };
  };
  evidence: { type: ['Evidence']; name: string; description: string }[];
}

// Local payment descriptions only. An accredited badge must come from its independent issuer.
type LocalBadge = Exclude<BadgeId, 'accredited'>;
const ACHIEVEMENT: Record<LocalBadge, { name: string; narrative: string; evidence: string }> = {
  'email-verified': {
    name: 'Verified email',
    narrative: 'Holds an email address on this Home whose one-time code was verified, linked to this agent at the moment of the check.',
    evidence: 'The Home’s email sign-in index names this agent for an address the person presented.',
  },
  member: {
    name: 'Member',
    narrative: 'Signed in on this Home with a credential that custodies this agent, checked at the moment of the payment.',
    evidence: 'The Home’s session for this request is custody-grade for this agent.',
  },
  'demo-person': {
    name: 'Demo person',
    narrative: 'One of this Home’s demo people, checked while the Home runs demo people (a development estate).',
    evidence: 'The Home’s demo roster names this agent, and the Home has demo people turned on.',
  },
};

/** The badge as the gate states it: valid only for the payment it was checked for (`ttlSeconds`, default 10 min). */
export function badgeCredential(input: { badge: LocalBadge; issuerOrigin: string; issuerName: string; chainId: number; person: Address; now: Date; ttlSeconds?: number; checkId: string }): OpenBadgeCredentialV3 {
  const a = ACHIEVEMENT[input.badge];
  const origin = input.issuerOrigin.replace(/\/$/, '');
  return {
    '@context': OB3_CONTEXT,
    type: ['VerifiableCredential', 'OpenBadgeCredential'],
    id: `urn:uuid:${input.checkId}`,
    issuer: { id: origin, type: ['Profile'], name: input.issuerName },
    validFrom: input.now.toISOString(),
    validUntil: new Date(input.now.getTime() + (input.ttlSeconds ?? 600) * 1000).toISOString(),
    name: a.name,
    credentialSubject: {
      id: `did:pkh:eip155:${input.chainId}:${input.person.toLowerCase()}`,
      type: ['AchievementSubject'],
      achievement: { id: `${origin}/badges/${input.badge}`, type: ['Achievement'], name: a.name, criteria: { narrative: a.narrative } },
    },
    evidence: [{ type: ['Evidence'], name: 'checked at the moment of paying', description: a.evidence }],
  };
}
