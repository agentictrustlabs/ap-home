// Spec 470 §5.1. The organization's private issuance service. No signing keys, general
// digest-signing method, credentials or signatures in its operational database.
import { MIN_STATUS_LIST_ENTRIES } from '@agenticprimitives/verifiable-credentials';
import {
  MAX_ACCOUNT_SIGNATURE_BYTES, accountAnchorCommitment, accountCredentialBody, accountDigest, accountProofDigest, accountProofTypedData,
  attachAccountProof, encodeAccountObject, parseDidPkhEip155, verifyAccountProof,
  type AccountAgreementPins, type AccountCredentialBody, type AccountProofTypedData, type AccountSignatureReader,
} from '@agenticprimitives/verifiable-credentials/account';
import { z } from 'zod';
import { parseMembershipOrder, type MembershipOrder, type MembershipReservation } from './organization-member-authority.js';
import { membershipDigest } from './organization-member-profile.js';
import type { OrganizationMemberEnv } from './organization-member-providers.js';
import type { MembershipJob } from './organization-member-publication.js';
import type { MembershipSql } from './organization-member-sql.js';

type Hex = `0x${string}`;
type Job = { reservation: string; bindingDigest: string; commitment: Hex };
type Allocation = { salt: Hex; handles: { revocation: Hex; suspension: Hex } };
export type MembershipSigningReceipt =
  | { state: 'absent' | 'pending' | 'refused' }
  | { state: 'signed'; digest: Hex; signature: Hex };
export interface MembershipSigningRequest {
  operation: Hex;
  digest: Hex;
  typed: AccountProofTypedData;
  body: AccountCredentialBody;
  order: MembershipOrder;
  deadline: number;
}
export interface MembershipSigningPorts {
  sql: MembershipSql;
  agreement: AccountAgreementPins;
  issuer: string;
  definitionDigest: Hex;
  now(): number;
  accounts: AccountSignatureReader;
  /** Authenticate the reservation, nonce receipt and all live decisions independently of the caller. */
  revalidate(order: MembershipOrder): Promise<MembershipReservation | null>;
  /** The church's own decision over its active situation and the exact steward release. */
  claims(order: MembershipOrder): Promise<{ organization: string; member: true } | null>;
  /** Private issuer store. Reopen the original salt, derive both handles from the reserved slots. */
  allocation(request: Omit<MembershipReservation, 'freshUntil'>): Promise<Allocation | null>;
  /** Independently enforce scope, body, approval and deadline at the key. Bind operation to one
   * digest permanently. Return absence only for an operation the custodian never accepted. */
  custody: {
    epoch(issuer: string): Promise<number | null>;
    lookup(operation: Hex, request: MembershipSigningRequest): Promise<MembershipSigningReceipt>;
    submit(request: MembershipSigningRequest): Promise<MembershipSigningReceipt>;
  };
  /** Both operations are create-or-compare. Missing acknowledgments are retried with identical bytes. */
  save(job: Job & { credential: string; order: MembershipOrder }): Promise<boolean>;
  /** False is a terminal queue refusal. An unavailable publisher must throw. */
  enqueue(job: MembershipJob): boolean | Promise<boolean>;
}

const id = z.string().regex(/^urn:uuid:[0-9a-f-]{36}$/);
const plan = z.strictObject({
  binding: membershipDigest, allocation: membershipDigest, epoch: z.int().nonnegative(),
  credential: id, revocation: id, suspension: id, digest: membershipDigest,
  secured: membershipDigest.nullable(), accepted: z.literal(0).or(z.literal(1)),
  queued: z.literal(-1).or(z.literal(0)).or(z.literal(1)), lease: z.int().nonnegative(),
});
const primaryType = 'ApCredentialV1';
const index = z.int().nonnegative().lt(MIN_STATUS_LIST_ENTRIES);
const reservationSchema = z.strictObject({
  reservation: membershipDigest, bindingDigest: membershipDigest, freshUntil: z.int().positive(),
  slots: z.strictObject({ revocation: index, suspension: index }),
});
const hex = membershipDigest.transform(value => value as Hex);
const allocationSchema = z.strictObject({ salt: hex, handles: z.strictObject({ revocation: hex, suspension: hex }) });
const receiptSchema = z.union([
  z.strictObject({ state: z.enum(['absent', 'pending', 'refused']) }),
  z.strictObject({ state: z.literal('signed'), digest: hex,
    signature: z.string().max(2 + MAX_ACCOUNT_SIGNATURE_BYTES * 2).regex(/^0x[0-9a-f]+$/i).transform(value => value as Hex) }),
]);
export { allocationSchema as membershipAllocationSchema, reservationSchema as membershipReservationSchema, receiptSchema as membershipReceiptSchema };
const claimFields = z.strictObject({ member: z.literal(true), organization: z.string() });

// SQL records contain only references and delivery progress. A lock orders local submissions.
// An issuer-wide operation ID and the custodian's durable receipt also cover a lost response.
export function createOrganizationMemberSigner(p: MembershipSigningPorts): NonNullable<OrganizationMemberEnv['ORGANIZATION_MEMBER_SIGNER']> {
  const { sql, issuer, agreement, definitionDigest } = p;
  const account = parseDidPkhEip155(issuer);
  const definition = agreement.definitions.find(d => d.definitionDigest === definitionDigest);
  if (!account || account.chainId !== agreement.chainId || definition?.credentialType !== 'OrganizationMember' ||
      !Number.isSafeInteger(agreement.maxAnchorDelaySeconds) || agreement.maxAnchorDelaySeconds <= 0 ||
      !Number.isSafeInteger(agreement.maxHeadAgeSeconds) || agreement.maxHeadAgeSeconds <= 0) {
    throw Error('Invalid membership signing profile');
  }
  const expected = { signer: issuer, agreementDigest: agreement.digest };
  sql.exec(`CREATE TABLE IF NOT EXISTS membership_signing (
    operation TEXT PRIMARY KEY, binding TEXT NOT NULL, allocation TEXT NOT NULL, epoch INTEGER NOT NULL,
    credential TEXT NOT NULL, revocation TEXT NOT NULL, suspension TEXT NOT NULL, digest TEXT NOT NULL,
    secured TEXT, accepted INTEGER NOT NULL DEFAULT 0, queued INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0
  ) STRICT`);
  const load = (operation: string) => plan.parse(sql.exec(`SELECT binding,allocation,epoch,credential,revocation,
    suspension,digest,secured,accepted,queued,lease FROM membership_signing WHERE operation=?`, operation)[0]);

  return {
    async signOnce(input) {
      try {
        const parsed = parseMembershipOrder(input, account.chainId, account.address, p.now());
        if (!parsed || parsed.issuer !== issuer || parsed.definitionDigest !== definitionDigest ||
            parsed.policyDigest !== definition.policyDigest || parsed.agreementDigest !== agreement.digest) return 'refused';
        const order = Object.freeze({ ...parsed });
        const { reservation, bindingDigest, credentialValidFrom: validFrom, credentialValidUntil: validUntil } = order;
        const operation = accountDigest({ purpose: 'ap.organization-member-signing.v1', reservation });
        const release = reservationSchema.parse(await p.revalidate(order));
        if (release.reservation !== reservation || release.bindingDigest !== bindingDigest || p.now() >= release.freshUntil) return 'refused';
        const { slots } = release;
        const [rawAllocation, epoch] = await Promise.all([
          p.allocation({ reservation, bindingDigest, slots }), p.custody.epoch(issuer),
        ]);
        const allocation = allocationSchema.parse(rawAllocation);
        if (allocation.handles.revocation === allocation.handles.suspension ||
            epoch === null || !Number.isSafeInteger(epoch) || epoch < 0) return 'refused';
        const allocationDigest = accountDigest({ ...allocation, slots });
        let deadline = Math.min(order.freshUntil, release.freshUntil, validUntil);
        const current = () => {
          const t = p.now();
          return Number.isSafeInteger(t) && t >= order.observedAt && t >= validFrom && t < deadline &&
            t - validFrom <= agreement.maxAnchorDelaySeconds;
        };
        async function approved() {
          const [live, claims] = await Promise.all([p.revalidate(order), p.claims(order)]);
          const r = reservationSchema.parse(live);
          if (r.reservation !== reservation || r.bindingDigest !== bindingDigest ||
              accountDigest({ ...allocation, slots: r.slots }) !== allocationDigest ||
              !claimFields.safeParse(claims).success || claims?.organization !== order.organization) return false;
          deadline = Math.min(deadline, r.freshUntil);
          return current();
        }
        if (!current()) return 'refused';
        // Only these three random references depend on the builder. Reconstruct every other
        // field from authenticated inputs, then require equality with the first typed digest.
        const body = accountCredentialBody({ issuer, subject: order.subject, agreement, definitionDigest,
          validFrom, validUntil, claims: { organization: order.organization, member: true } });
        const [revocation, suspension] = body.credentialStatus;
        revocation.handle = allocation.handles.revocation;
        suspension.handle = allocation.handles.suspension;
        const candidate = accountProofDigest(accountProofTypedData(primaryType, body, expected, epoch));
        const row = sql.transaction(() => {
          sql.exec(`INSERT INTO membership_signing(operation,binding,allocation,epoch,credential,revocation,suspension,digest)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(operation) DO NOTHING`, operation, bindingDigest, allocationDigest,
            epoch, body.id, revocation.id, suspension.id, candidate);
          return load(operation);
        });
        if (row.binding !== bindingDigest || row.epoch !== epoch || row.allocation !== allocationDigest) return 'refused';
        body.id = row.credential;
        revocation.id = row.revocation;
        suspension.id = row.suspension;
        const typed = accountProofTypedData(primaryType, body, expected, epoch);
        const digest = accountProofDigest(typed);
        if (row.digest !== digest) return 'refused';
        if (row.queued === -1) return 'refused';
        if (row.queued === 1) return row.accepted && row.secured && await approved() ? 'signed' : 'refused';

        const lookupAt = p.now();
        let receipt = receiptSchema.parse(await p.custody.lookup(operation, structuredClone({ operation, digest, typed, body, order, deadline })));
        if (receipt.state === 'absent') {
          if (row.accepted || row.secured || !await approved()) return 'refused';
          const t = p.now();
          // No await between the conditional lease and the call. A crashed caller can
          // recover only after another read from the key service, under the same operation ID.
          if (!current()) return 'refused';
          const taken = sql.exec(`UPDATE membership_signing SET lease=? WHERE operation=? AND binding=?
            AND digest=? AND lease=? AND lease<=? AND accepted=0 AND secured IS NULL RETURNING operation`,
            t + 5, operation, bindingDigest, digest, row.lease, lookupAt);
          if (!taken.length) return 'pending';
          receipt = receiptSchema.parse(await p.custody.submit(structuredClone({ operation, digest, typed, body, order, deadline })));
        }
        // A pending or signed answer proves the operation exists. A subsequent absence is a
        // conflict, even after expiry of the dispatch lease or a failed verification.
        if (receipt.state === 'pending' || receipt.state === 'signed') {
          const accepted = sql.exec(`UPDATE membership_signing SET accepted=1 WHERE operation=? AND binding=?
            AND digest=? RETURNING operation`, operation, bindingDigest, digest);
          if (!accepted.length) return 'refused';
        }
        if (receipt.state === 'pending') return 'pending';
        if (receipt.state !== 'signed' || receipt.digest !== digest || !current()) return 'refused';
        const secured = attachAccountProof(primaryType, body, expected, epoch, receipt.signature);
        const verified = await verifyAccountProof({ primaryType, secured, expected, accounts: p.accounts,
          at: { head: { now: p.now(), maxAgeSeconds: agreement.maxHeadAgeSeconds } } });
        if (verified.result !== 'valid' || verified.bodyDigest !== typed.message.bodyDigest ||
            verified.block.timestamp > p.now()) return 'refused';
        // The account reader or protected save can outlast a head's remaining freshness.
        deadline = Math.min(deadline, verified.block.timestamp + agreement.maxHeadAgeSeconds + 1);
        if (!await approved()) return 'refused';
        const { securedDigest } = verified;
        const pinned = sql.exec(`UPDATE membership_signing SET secured=? WHERE operation=? AND digest=?
          AND (secured IS NULL OR secured=?) RETURNING operation`, securedDigest, operation, digest, securedDigest);
        if (!pinned.length) return 'refused';
        const commitment = accountAnchorCommitment({ agreementDigest: agreement.digest, issuer, salt: allocation.salt, securedDigest });
        const job = Object.freeze({ reservation, bindingDigest, commitment });
        if (await p.save({ ...job, order, credential: encodeAccountObject(secured) }) !== true) return 'pending';
        if (!await approved()) return 'refused';
        // A missed slot or full batch is terminal for these approved bytes. A lost queue
        // reply leaves the job unresolved, so a caller with the same grant can recover it unchanged.
        let queued: unknown;
        try {
          queued = await p.enqueue({ ...job, agreementDigest: agreement.digest, credentialValidFrom: validFrom,
            credentialValidUntil: validUntil });
        } catch { return 'pending'; }
        if (typeof queued !== 'boolean') return 'pending';
        const outcome = queued ? 1 : -1;
        const done = sql.exec(`UPDATE membership_signing SET queued=? WHERE operation=? AND digest=? AND secured=?
          AND queued IN (0,?) RETURNING operation`, outcome, operation, digest, securedDigest, outcome);
        return queued && done.length ? 'signed' : 'refused';
      } catch {
        // A failed read never means "no previous signature". Recover only on a fresh invocation under the same mandate.
        return 'refused';
      }
    },
  };
}
