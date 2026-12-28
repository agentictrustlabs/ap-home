// Spec 470 §5. Private holder service. The member's authenticated vault decision is the source of consent.
// The SQLite writer holds replay barriers and immutable commitments, never consent records or VC data.
import { accountDigest, parseDidPkhEip155 } from '@agenticprimitives/verifiable-credentials/account';
import { z } from 'zod';
import { organizationMemberConsentSchema, type OrganizationMemberConsent } from './organization-member-holder.js';
import { membershipAddress, membershipDigest, membershipScope } from './organization-member-profile.js';
import { observation, pilot, type MemberHolder } from './organization-member-providers.js';
import type { MembershipSql } from './organization-member-sql.js';

const authorization = z.strictObject({
  owner: membershipAddress, scopeDigest: membershipDigest, situationDigest: membershipDigest,
  consent: organizationMemberConsentSchema.extend({ status: z.enum(['active', 'withdrawn']) }),
});
export { authorization as membershipConsentDecisionSchema };
const situationRead = observation.omit({ approval: true });
const deposit = z.strictObject({
  member: membershipAddress, chainId: z.int().positive(), requestDigest: membershipDigest,
  consentRevision: z.int().nonnegative(), deadline: z.int().positive(), recordDigest: membershipDigest,
  key: z.string().regex(/^credential\.received:organization:ap-account-v1:0x(?!0{64}$)[0-9a-f]{64}$/),
});
type Deposit = z.output<typeof deposit>;
type Scope = ReturnType<typeof membershipScope>;
type Evidence = Omit<MemberHolder, 'prepare' | 'consent' | 'claimDeposit'>;

export interface MembershipConsentPorts {
  sql: MembershipSql;
  now(): number;
  pilot: unknown;
  evidence: Evidence;
  /** Fresh, privately authenticated read under the member's grant. Verify the owner’s signature on
   * the whole decision. A caller-supplied record is never a source. Return a withdrawal explicitly. */
  readAuthorization(scopeDigest: string): Promise<z.input<typeof authorization> | null>;
  /** Independently authenticate the issuer and exact active membership under the holder's agreement. */
  readSituation(scope: Scope): Promise<z.input<typeof situationRead> | null>;
}

const requestId = (requestDigest: string) => accountDigest({ requestDigest });

/** Called by the authenticated cancellation path before acknowledging withdrawal. Never expose
 * this operation on the runtime binding. The vault records the decision, SQLite bars older reads. */
export function withdrawMembershipConsent(sql: MembershipSql, scopeDigest: string, revision: number) {
  sql.exec(`INSERT INTO holder_consent_heads(scope,revision,decision) VALUES(?,?,NULL)
    ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision,decision=NULL
    WHERE holder_consent_heads.revision<=excluded.revision`,
    membershipDigest.parse(scopeDigest), z.int().nonnegative().parse(revision));
}

interface ConsentService extends MemberHolder {
  /** The issuer compares its current membership record with the member’s consent. */
  consentForSituation(requestDigest: string, situationDigest: string): ReturnType<MemberHolder['consent']>;
}

export function organizationMemberConsentService(p: MembershipConsentPorts): ConsentService {
  const { sql, evidence } = p;
  let settings = p.pilot;
  if (typeof settings === 'string') {
    try { settings = JSON.parse(settings); } catch { throw Error('membership_holder_unconfigured'); }
  }
  const parsed = pilot.safeParse(settings);
  if (!parsed.success || parsed.data.validFrom >= parsed.data.validUntil ||
      [p.now, p.readAuthorization, p.readSituation, evidence?.readAccountSignature, evidence?.issuerTrust,
        evidence?.standing, evidence?.issuanceAnchor, evidence?.status].some(f => typeof f !== 'function')) {
    throw Error('membership_holder_unconfigured');
  }
  const s = parsed.data;
  const live = (t: number) => Number.isSafeInteger(t) && s.validFrom <= t && t < s.validUntil;
  sql.exec(`CREATE TABLE IF NOT EXISTS holder_consent_heads (
    scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, decision TEXT
  ) STRICT`);
  sql.exec(`CREATE TABLE IF NOT EXISTS holder_consent_requests (
    request TEXT PRIMARY KEY, scope TEXT NOT NULL, epoch TEXT NOT NULL UNIQUE, decision TEXT NOT NULL,
    destination TEXT UNIQUE, deposit TEXT, CHECK ((destination IS NULL) = (deposit IS NULL))
  ) STRICT`);

  // A withdrawn decision advances the same revision barrier. Seeing conflicting bytes for a single
  // revision blocks that revision permanently. A late read cannot restore an earlier decision.
  function observe(scope: string, revision: number, decision: string) {
    const current = sql.exec('SELECT revision,decision FROM holder_consent_heads WHERE scope=?', scope)[0];
    if (current) {
      if (revision < Number(current.revision)) return false;
      if (revision === current.revision) {
        if (current.decision === decision) return true;
        sql.exec('UPDATE holder_consent_heads SET decision=NULL WHERE scope=?', scope);
        return false;
      }
    }
    sql.exec('INSERT OR REPLACE INTO holder_consent_heads(scope,revision,decision) VALUES(?,?,?)', scope, revision, decision);
    return true;
  }

  async function read(scopeDigest: string) {
    const a = authorization.safeParse(await p.readAuthorization(scopeDigest));
    if (!a.success || a.data.scopeDigest !== scopeDigest || a.data.owner !== a.data.consent.member) return null;
    const c = a.data.consent;
    const scope = membershipScope(s.chainId, s.org, c.member, s.profile);
    if (accountDigest(scope) !== scopeDigest || c.org !== s.org || c.member === s.org ||
        c.profile !== s.profile || c.chainId !== s.chainId) return null;
    const decision = accountDigest(a.data);
    const revision = c.revision;
    if (!sql.transaction(() => observe(scopeDigest, revision, decision)) || c.status !== 'active' ||
        c.agreementDigest !== s.agreementDigest || c.policyDigest !== s.policyDigest ||
        c.definitionDigest !== s.definitionDigest || c.termsContext !== s.termsContext ||
        c.maxHeadAgeSeconds !== s.maxHeadAgeSeconds || c.maxAnchorDelaySeconds !== s.maxAnchorDelaySeconds) return null;
    return { decision, scope, consent: { ...c, status: c.status }, situation: a.data.situationDigest };
  }

  // Called only inside the final transaction. A retry may move the deadline after a fresh read.
  // The decision, request, epoch, destination and stored bytes must all remain identical.
  function bind(scope: string, epoch: string, decision: string, c: OrganizationMemberConsent, claim?: Deposit) {
    const request = requestId(c.requestDigest);
    const row = sql.exec('SELECT scope,epoch,decision,destination,deposit FROM holder_consent_requests WHERE request=?', request)[0];
    if (!row || row.decision !== decision || row.scope !== scope || row.epoch !== epoch) return false;
    if (!claim) return true;
    const destination = accountDigest({ key: claim.key });
    const commitment = accountDigest({ destination, recordDigest: claim.recordDigest });
    if (row.destination !== null) return row.destination === destination && row.deposit === commitment;
    sql.exec('UPDATE holder_consent_requests SET destination=?,deposit=? WHERE request=?', destination, commitment, request);
    return true;
  }

  async function authorize(scopeDigest: string, request?: string, claim?: Deposit, situationDigest?: string): Promise<OrganizationMemberConsent | null> {
    const start = p.now();
    if (!live(start) || !s.participants.some(d => d === scopeDigest)) return null;
    const first = await read(scopeDigest);
    if (!first || (situationDigest !== undefined && first.situation !== situationDigest)) return null;
    const c = first.consent;
    if ((request !== undefined && request !== c.requestDigest) || c.validFrom > start || start >= c.validUntil) return null;
    if (claim && (claim.member !== c.member || claim.chainId !== c.chainId || claim.consentRevision !== c.revision ||
        claim.deadline <= start || claim.deadline > Math.min(start + 60, c.validUntil, s.validUntil))) return null;
    const observed = situationRead.safeParse(await p.readSituation(first.scope));
    if (!observed.success || observed.data.scopeDigest !== scopeDigest) return null;
    const { situation, observedAt, freshUntil } = observed.data;
    if (accountDigest(situation) !== first.situation || situation.admissionDigest === situation.acceptanceDigest ||
        Date.parse(situation.admittedAt) > observedAt * 1000 || freshUntil - observedAt > 60) return null;
    const final = await read(scopeDigest);
    if (!final || first.decision !== final.decision) return null;
    const epoch = accountDigest({ scopeDigest, membershipEpoch: situation.membershipEpoch });
    return sql.transaction(() => {
      const now = p.now();
      if (!live(now) || now < start || observedAt > now || now >= Math.min(freshUntil, c.validUntil, situation.membershipUntil) ||
          (claim && (now >= claim.deadline || claim.deadline > Math.min(freshUntil, situation.membershipUntil))) ||
          !observe(scopeDigest, c.revision, first.decision)) return null;
      if (request === undefined) {
        sql.exec('INSERT OR IGNORE INTO holder_consent_requests(request,scope,epoch,decision) VALUES(?,?,?,?)',
          requestId(c.requestDigest), scopeDigest, epoch, first.decision);
      }
      return bind(scopeDigest, epoch, first.decision, c, claim) ? c : null;
    });
  }

  async function existing(request: string, claim?: Deposit, situationDigest?: string) {
    try {
      if (!membershipDigest.safeParse(request).success) return null;
      const row = sql.exec('SELECT scope FROM holder_consent_requests WHERE request=?', requestId(request))[0];
      return typeof row?.scope === 'string' ? await authorize(row.scope, request, claim, situationDigest) : null;
    } catch { return null; }
  }

  return {
    async prepare(scope, agreementDigest) {
      try {
        const who = parseDidPkhEip155(scope.subject);
        if (!who || who.chainId !== s.chainId || who.address === s.org || agreementDigest !== s.agreementDigest) return null;
        const expected = membershipScope(s.chainId, s.org, who.address, s.profile);
        const scopeDigest = accountDigest(expected);
        if (accountDigest(scope) !== scopeDigest) return null;
        const approved = await authorize(scopeDigest);
        return approved && { requestDigest: approved.requestDigest };
      } catch { return null; }
    },
    consent: request => existing(request),
    async consentForSituation(request, situationDigest) {
      if (!membershipDigest.safeParse(situationDigest).success) return null;
      return existing(request, undefined, situationDigest);
    },
    async claimDeposit(input) {
      const i = deposit.safeParse(input);
      return i.success && !!await existing(i.data.requestDigest, i.data);
    },
    readAccountSignature: q => evidence.readAccountSignature(q),
    issuerTrust: q => evidence.issuerTrust(q),
    standing: o => evidence.standing(o),
    issuanceAnchor: (o, q) => evidence.issuanceAnchor(o, q),
    status: (o, q) => evidence.status(o, q),
  };
}
