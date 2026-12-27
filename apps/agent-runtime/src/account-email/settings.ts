// THE ONE SETTING (`ACCOUNT_EMAIL`, JSON), pinned in each Worker that takes part: approver, authority, signer, runtime
// and issuer vault. Unset for every estate: the path does not exist there. Public values and token DIGESTS only; it is
// set as a Worker secret all the same, so that the list of residents is in no repository and no dashboard.
//
// Two questions, kept apart:
//   parseAccountEmailSettings   is this a well-formed installation? Throws `account_email_not_configured`.
//   requireLive                 may anything be issued NOW? S2's window and the list's own expiry. Throws
//                               `account_email_not_live`. Suspend and revoke do not ask it: a credential must stay
//                               revocable after the approval that made it has ended.
import { z } from 'zod';
import { DEFAULT_SUBSET_HANDLERS, ISSUANCE_RAR_TYPE, intentDigest, issuanceTypeToken, readGrant, type Delegation, type EnforcerAddresses, type StandingWireV1 } from '@agenticprimitives/delegation';
import { formatDidPkhEip155, type AccountAgreementPins } from '@agenticprimitives/verifiable-credentials/account';
import type { Hex32 } from '@agenticprimitives/verifiable-credentials';
import type { Address, Hex } from 'viem';
import { parseIssuanceStanding } from '../evidence/issuance-standing.js';
import { ACCOUNT_EMAIL_RULE, ACCOUNT_STANDING_MAX_SECONDS, accountEmailAgreement, accountEmailProfile, accountIssuerKeyId } from './profile.js';

const address = z.string().regex(/^0x(?!0{40}$)[0-9a-f]{40}$/).transform((v) => v as Address);
const digest = z.string().regex(/^0x(?!0{64}$)[0-9a-f]{64}$/).transform((v) => v as Hex32);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const seconds = z.number().int().positive().max(1e11);
const file = z.strictObject({
  type: z.literal('ap.account-email.v1'),
  estate: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  homeOrigin: z.url({ protocol: /^https$/ }).refine((v) => new URL(v).origin === v),
  /** The issuer account's one custodian and the custody epoch its signatures are made under. */
  custodian: address, custodyEpoch: z.number().int().min(0).max(1e9),
  /** Who may ask: the issuer actor S2's children are delegated to. */
  actor: address,
  audience: z.string().min(1).max(256),
  chain: z.strictObject({ chainId: z.number().int().positive(), genesisHash: digest,
    registry: z.strictObject({ address, codeHash: digest }),
    approvedAccounts: z.strictObject({ codeHashes: z.array(digest).min(1).max(8), implementations: z.array(address).min(1).max(8) }) }),
  approvedHashRegistry: address,
  /** S2 as the ceremony built it (`StandingWireV1`). */
  standing: z.unknown(),
  /** `residentDigest(estate, agent)` of each allowed resident, and when the list ends. */
  residents: z.strictObject({ until: seconds, digests: z.array(digest).min(1).max(20) }),
  /** SHA-256 of two caller tokens of the runtime's key entrypoint: the signer Worker's and the operator's. */
  callers: z.strictObject({ signerSha256: sha, statusSha256: sha }),
});

export interface AccountEmailSettings {
  estate: string; homeOrigin: string; chainId: number;
  issuer: Address; issuerDid: string; custodian: Address; custodyEpoch: number; actor: Address; approver: Address;
  audience: string; issuerKeyId: string; definitionDigest: Hex32; policyDigest: Hex32;
  standing: StandingWireV1; standingHash: Hex; validAfter: number; validUntil: number;
  enforcers: EnforcerAddresses; delegationManager: Address; approvedHashRegistry: Address;
  chain: z.output<typeof file>['chain'];
  agreement: AccountAgreementPins; agreementDocument: object;
  residents: { until: number; digests: readonly Hex32[] };
  callers: { signerSha256: string; statusSha256: string };
}

/** A resident as the list names them. An address can be recovered by trying addresses: this keeps it out of sight, not secret. */
export const residentDigest = (estate: string, agent: string): Hex32 =>
  intentDigest({ type: 'AccountEmailResidentV1', estate, agent: agent.toLowerCase() }) as Hex32;

const only = (v: unknown): string => {
  const a = JSON.parse(String(v)) as unknown;
  if (!Array.isArray(a) || a.length !== 1 || typeof a[0] !== 'string') throw Error();
  return a[0];
};

export function parseAccountEmailSettings(text: string | undefined): AccountEmailSettings {
  try {
    const c = file.parse(JSON.parse(text ?? ''));
    const standing = parseIssuanceStanding(c.standing);
    const wire = { ...standing.wire, salt: BigInt(String(standing.wire.salt)) } as unknown as Delegation;
    const issuer = wire.delegator.toLowerCase() as Address, approver = wire.delegate.toLowerCase() as Address;
    const { chainId } = c.chain;
    const { definitionDigest, policyDigest } = accountEmailProfile(c.homeOrigin);
    // S2 as its CAVEATS say it, never as the envelope beside them does: exactly this pair, this key id, this rule.
    const grant = readGrant(wire, ISSUANCE_RAR_TYPE, standing.enforcers, DEFAULT_SUBSET_HANDLERS);
    const issuerKeyId = accountIssuerKeyId(c.estate);
    if (!grant || standing.chainId !== chainId || only(grant.limits?.types) !== issuanceTypeToken({ credentialTypeDigest: definitionDigest, policyDigest }) ||
        only(grant.limits?.issuerKeyIds) !== issuerKeyId || only(grant.limits?.audiences) !== c.audience || only(grant.limits?.ruleIds) !== ACCOUNT_EMAIL_RULE) throw Error();
    const validAfter = grant.validAfter ?? 0, { validUntil } = grant;
    if (validAfter < 1 || validUntil <= validAfter || validUntil - validAfter > ACCOUNT_STANDING_MAX_SECONDS) throw Error();
    // Four parties, four keys: nobody approves for himself.
    if (new Set([issuer, approver, c.custodian, c.actor]).size !== 4 || new Set(c.residents.digests).size !== c.residents.digests.length ||
        [issuer, c.actor].some((a) => c.residents.digests.includes(residentDigest(c.estate, a))) || c.callers.signerSha256 === c.callers.statusSha256) throw Error();
    const { document, pins } = accountEmailAgreement(c.chain, c.homeOrigin);
    return {
      estate: c.estate, homeOrigin: c.homeOrigin, chainId, issuer, issuerDid: formatDidPkhEip155({ chainId, address: issuer }), custodian: c.custodian, custodyEpoch: c.custodyEpoch,
      actor: c.actor, approver, audience: c.audience, issuerKeyId, definitionDigest, policyDigest, standing, standingHash: standing.ref, validAfter, validUntil,
      enforcers: standing.enforcers, delegationManager: standing.delegationManager.toLowerCase() as Address, approvedHashRegistry: c.approvedHashRegistry,
      chain: c.chain, agreement: pins, agreementDocument: document, residents: c.residents, callers: c.callers,
    };
  } catch { throw Error('account_email_not_configured'); }
}

/** Everything that issues asks this first, with its own clock. */
export function requireLive(s: AccountEmailSettings, now: number): void {
  if (!Number.isSafeInteger(now) || now < s.validAfter || now >= s.validUntil || now >= s.residents.until) throw Error('account_email_not_live');
}
export function requireResident(s: AccountEmailSettings, agent: string): void {
  if (!/^0x(?!0{40}$)[0-9a-f]{40}$/.test(agent) || !s.residents.digests.includes(residentDigest(s.estate, agent))) throw Error('account_email_not_listed');
}
