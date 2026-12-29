// THE ESTATE'S ISSUANCE APPROVER, as a private Worker (Ring 0 spec 465 §6.2.3 "Where it runs", §6.3 rules 2 and 5).
//
// Reached only by service binding: the evidence authority's `ESTATE_APPROVER`. It has no route and no public
// hostname. It wraps the approver handler (estate-approver.ts) and gives it real ports, each this Worker's own:
//
//   readConnection      the kept observation from the issuer vault host (`ESTATE_MEMBERSHIP_HOST.kept`, under the
//                       approver's own token), and the row's evidence checked here: custody read through THIS Worker's
//                       chain reader at the town's verified head; a mailbox receipt verified against THIS Worker's
//                       pinned key and spent once in THIS Worker's ledger.
//   readApprovedBadge   the badge from the same `kept` answer, with the facet this Worker resolved on chain.
//   accredited          the town's accreditation walk (`MEMBERSHIP_ACCREDITATION.resolve`), for the pinned link and root.
//   mandate             a CHILD of the standing wire S, from the approver key A to the issuer actor, bound to the
//                       credential's digest for 300 seconds, signed by A at the key service, and kept in the state
//                       object so a repeated read returns the same wire.
//
// WHAT IT HOLDS. Key A's caller at the key service (it can sign an EIP-712 digest with A and nothing else), its own
// chain reader, the approver's token for the vault host, and S. It holds NO authority caller and NO issuing caller:
// alone it can sign a child nobody accepts without the authority's own checks, and it can sign no credential.
import { reservedVerifier } from '../reserved-evidence.js';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { recoverAddress, toBytes, toHex, type Address, type Hex } from 'viem';
import { intentDigest, type Delegation } from '@agenticprimitives/delegation';
import { RemoteAgenticKmsSigner } from '@agenticprimitives/key-custody';
import type { VcJwtIssuerFacet } from '@agenticprimitives/verifiable-credentials';
import { parseEstateIssuer } from '@ap-home/shared/estate-issuer';
import { issuerKeyReading } from '@ap-home/shared/issuer-key-reading';
import { agenticKmsConfig } from '../akcs.js';
import { ACCOUNT_EMAIL_URLS, accountEmailGrant, type AccountEmailEnv } from '../account-email/workers.js';
import { mailboxEvidencePorts, type MailboxReceiptPinEnv } from '../estate-mailbox-receipt.js';
import type { EstateEvidencePorts } from '../estate-credential-types.js';
import { reservedStanding } from './estate-badge.js';
import { authorityConfig } from './authority.js';
import type { EstateBadgeOrder } from './client.js';
import { createEstateBadgeApprover, type EstateApproverPorts } from './estate-approver.js';
import { withEstateRules } from './estate-rules.js';
import { estateApproverReads, type ApproverHost } from './estate-approver-reads.js';
import { deriveIssuanceChild, parseIssuanceStanding, standingPinsOf } from './issuance-standing.js';
import { ledgerPorts, objectLedger, type LedgerObject, type LedgerStorage } from './object-ledger.js';
import { chainJudgement, operatorBatch, operatorChain, type ChainJudgement, type OperatorChainEnv } from './operator-chain.js';

/** The town's accreditation service (ap-town `town-accreditation`): Core `resolveAccreditation` over its own readers. */
export interface AccreditationService {
  resolve(question: { issuer: string; accreditation: { uid: Hex; chainId: number }; credentialType: string; typeDefinition: Hex; at: number; rootDigest: Hex }):
    Promise<{ decision: string; root?: { digest?: string } } | null>;
}
/** The issuer vault host's approver interface (apps/vault `EstateMembershipHost`), each call under the approver's token. */
export interface MembershipHostRpc {
  kept(operation: Hex, token: string): ReturnType<ApproverHost['kept']>;
}
interface ObjectNamespace<T> { idFromName(name: string): unknown; get(id: unknown): T }

export interface EstateApproverEnv extends OperatorChainEnv, MailboxReceiptPinEnv, AccountEmailEnv {
  /** The authority's configuration, as THIS Worker pins it (JSON, `authorityConfig`): chain, enforcers, the estate
   *  facets with their badge and standing pins, and the issuer caller. Data, not a secret. */
  AUTHORITY_CONFIG: string;
  /** Who may ask: `{ tokenHash, validFrom, expiresAt }` (JSON) for the authority's approver token. */
  APPROVER_CALLER: string;
  /** S: the signed standing wire (JSON `StandingWireV1`, from the ceremony's `standing`). Data, not a secret. */
  ISSUANCE_STANDING: string;
  /** Optional separate approval for the reserved profile alone. */
  ISSUANCE_RESERVED_STANDING?: string;
  /** The estate issuer's public document (the same value the runtime's `ISSUER` holds), for the facet's liveness. */
  ISSUER: string;
  UNIVERSAL_SIGNATURE_VALIDATOR: string;
  /** The town's accreditation link for the issuer, and the one root this estate trusts: `{ uid, chainId, rootDigest }` (JSON). */
  ACCREDITATION: string;
  MEMBERSHIP_ACCREDITATION: AccreditationService;
  /** The vault Worker's `EstateMembershipHost` entrypoint, and the approver's own token for it (secret). */
  ESTATE_MEMBERSHIP_HOST: MembershipHostRpc;
  ESTATE_MEMBERSHIP_HOST_TOKEN: string;
  /** Key A at the key service: this Worker's own caller (secret) and the one key it may use. */
  AKCS_BASE_URL: string;
  AKCS_TENANT_ID: string;
  AKCS_APPROVER_TOKEN: string;
  AKCS_APPROVER_KEY_ID: string;
  AKCS_ACCEPTED_PROTECTION_LEVELS?: string;
  /** This Worker's state object: the kept children and the receipt ledger. */
  APPROVER_STATE: ObjectNamespace<LedgerObject>;
}

const APPROVER_ORIGIN = 'https://estate-approver.internal';
const hash32 = (v: unknown): v is Hex => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);

/**
 * KEY A's SIGNER. A is a secp256k1 signing key at the key service, used under signing purpose `EIP712` for the
 * 32-byte digest of a child delegation, through the caller `AKCS_APPROVER_TOKEN`. That caller is allowed this one
 * key's purpose and this one signing purpose, and no other caller in the tenant is allowed the key's purpose.
 *
 * WHICH KEY SERVICE. The SHARED one this Worker reaches over HTTPS (`AKCS_BASE_URL`, the estate's own tenant), which
 * signs `EIP712` with a secp256k1 key. A is not on the isolated listener: that listener holds the estate's P-256
 * issuing and status keys and is reached only from the operator's host (estate-server.ts, estate-publication-server.ts).
 * Nothing here uses a workload exchange, a private transport or an evidence token.
 */
export function approverKeySigner(env: Pick<EstateApproverEnv, 'AKCS_BASE_URL' | 'AKCS_TENANT_ID' | 'AKCS_APPROVER_TOKEN' | 'AKCS_APPROVER_KEY_ID' | 'AKCS_ACCEPTED_PROTECTION_LEVELS'>): (digest: Hex) => Promise<Hex> {
  const keyId = env.AKCS_APPROVER_KEY_ID?.trim();
  if (!keyId || !env.AKCS_APPROVER_TOKEN?.trim()) throw Error('approver_key_not_configured');
  const signer = new RemoteAgenticKmsSigner(agenticKmsConfig({ ...env, AKCS_TOKEN: env.AKCS_APPROVER_TOKEN }), { kind: 'key', keyId });
  return async (digest) => {
    const { signature } = await signer.signA2AAction({ digest: toBytes(digest), signingPurpose: 'EIP712' });
    if (signature.length !== 65) throw Error('approver_signature_invalid');
    return toHex(signature);
  };
}

/** The ports this Worker cannot be given by a variable. Injected by the tests; built from the bindings otherwise. */
export interface EstateApproverOverrides {
  now?(): number;
  custodies?: NonNullable<EstateEvidencePorts['custodies']>;
  ownsName?: NonNullable<EstateEvidencePorts['ownsName']>;
  reserved?: EstateEvidencePorts['reserved'];
  facet?(order: EstateBadgeOrder): Promise<VcJwtIssuerFacet | null>;
  sign?(digest: Hex): Promise<Hex>;
}

/** The approver handler's ports from this Worker's settings. Throws when a setting is missing or malformed. */
export function estateApproverPorts(env: EstateApproverEnv, over: EstateApproverOverrides = {}): EstateApproverPorts {
  const now = over.now ?? (() => Math.floor(Date.now() / 1000));
  const config = authorityConfig.parse(JSON.parse(env.AUTHORITY_CONFIG));
  const caller = JSON.parse(env.APPROVER_CALLER) as EstateApproverPorts['caller'];
  const accreditation = JSON.parse(env.ACCREDITATION) as { uid: Hex; chainId: number; rootDigest: Hex };
  if (!hash32(accreditation?.uid) || !hash32(accreditation.rootDigest) || !Number.isSafeInteger(accreditation.chainId) || accreditation.chainId < 1 ||
      Object.keys(accreditation).sort().join() !== 'chainId,rootDigest,uid') throw Error('approver_not_configured');
  const hostToken = env.ESTATE_MEMBERSHIP_HOST_TOKEN?.trim();
  if (!hostToken || typeof env.ESTATE_MEMBERSHIP_HOST?.kept !== 'function' || typeof env.MEMBERSHIP_ACCREDITATION?.resolve !== 'function' ||
      !env.APPROVER_STATE) throw Error('approver_not_configured');
  const standing = parseIssuanceStanding(env.ISSUANCE_STANDING);
  const pins = standingPinsOf(standing);
  if (standing.chainId !== config.chainId || standing.delegationManager.toLowerCase() !== config.enforcers.delegationManager)
    throw Error('approver_not_configured');
  const state = env.APPROVER_STATE.get(env.APPROVER_STATE.idFromName('approver'));
  const chain = () => ({ port: operatorChain(env, config.chainId), batch: operatorBatch(env) });
  // The issuer's vc+jwt facet as it is live on chain now: its anchor and the issuer agent's signature over it, read
  // by this Worker at the approval's verified head, for the key the order names, in one batch.
  const facetAt = (head: ChainJudgement) => over.facet ?? (async (order: EstateBadgeOrder) => {
    const issuer = parseEstateIssuer(env.ISSUER);
    if (!issuer || issuer.agent.toLowerCase() !== order.subject || issuer.chainId !== config.chainId) return null;
    const { block, batch } = await head.reader();
    const { liveness } = await issuerKeyReading(issuer, order.keyId, { head: { head: async () => block }, batch, nowMs: now() * 1000, usv: env.UNIVERSAL_SIGNATURE_VALIDATOR });
    return liveness?.live ? liveness.facet as unknown as VcJwtIssuerFacet : null;
  });
  const mailbox = mailboxEvidencePorts(env, ledgerPorts(state).receipts);
  const host: ApproverHost = {
    kept: (operation) => env.ESTATE_MEMBERSHIP_HOST.kept(operation, hostToken),
  };
  let keySigner: ((digest: Hex) => Promise<Hex>) | undefined;
  const sign = async (digest: Hex): Promise<Hex> => {
    const signature = await (over.sign ?? (keySigner ??= approverKeySigner(env)))(digest);
    // The key that answered must be A, the standing wire's delegate. Checked here, before the child leaves.
    if ((await recoverAddress({ hash: digest, signature })).toLowerCase() !== pins.approver) throw Error('approver_key_mismatch');
    return signature;
  };
  return {
    caller, origin: APPROVER_ORIGIN, now, config: () => config,
    // ONE APPROVAL: one verified head for the custody read and the facet's liveness, taken while the vault host answers.
    judgement(stages) {
      const head = chainJudgement(chain);
      if (!over.custodies || !over.facet) void stages.time('head', () => head.reader()).catch(() => undefined);
      const facet = facetAt(head);
      let connectionRead!: () => void, facetRead!: () => void;
      const chainRead = Promise.all([new Promise<void>((done) => { connectionRead = done; }), new Promise<void>((done) => { facetRead = done; })]);
      // The exit comparison starts when both have made their last chain read, beside the badge the host then builds.
      const settled = chainRead.then(() => stages.time('exit', () => head.settled()));
      const reads = estateApproverReads(host, { custodies: over.custodies ?? head.custodies, ownsName: over.ownsName ?? head.ownsName, now, ...(mailbox ? { mailbox } : {}),
        reserved: over.reserved ?? (order => reservedVerifier(env)(order)),
        facet: (order) => stages.time('facet', () => facet(order)).finally(facetRead) });
      return {
        readConnection: (order) => reads.readConnection(order).finally(connectionRead),
        readApprovedBadge: (order) => reads.readApprovedBadge(order),
        settled: () => settled,
      };
    },
    // The service's question takes the issuer as CAIP-10 and names the pinned link and root; only `accredited`
    // under exactly that root is yes. Null, a throw and any other decision are no.
    async accredited({ issuer, typeId, definitionDigest, now: at }) {
      if (!/^eip155:[1-9]\d*:0x[0-9a-f]{40}$/.test(issuer)) return false;
      const answer = await env.MEMBERSHIP_ACCREDITATION.resolve({
        issuer, accreditation: { uid: accreditation.uid, chainId: accreditation.chainId },
        credentialType: typeId, typeDefinition: definitionDigest, at, rootDigest: accreditation.rootDigest,
      });
      return answer?.decision === 'accredited' && answer.root?.digest === accreditation.rootDigest;
    },
    async mandate({ actor, order, step, now: at }) {
      // This Worker's own copy of the facet must pin exactly the wire it holds, for the agent it was signed by.
      const facets = config.facets.filter((f) => f.kind === 'estate-membership' && f.actor === actor && f.subject === order.subject &&
        f.credentialType === order.credentialType && f.profile === order.profile && f.keyId === order.keyId && f.akcsKeyId === order.akcsKeyId);
      const pinned = facets[0]?.standing;
      const parent = order.profile === 'reserved' ? parseIssuanceStanding(env.ISSUANCE_RESERVED_STANDING) : standing;
      if (facets.length !== 1 || !pinned || pinned.standingHash !== parent.ref || pinned.approver !== pins.approver ||
          parent.chainId !== config.chainId || parent.delegationManager.toLowerCase() !== config.enforcers.delegationManager ||
          String(parent.wire.delegate).toLowerCase() !== pins.approver ||
          String(parent.wire.delegator).toLowerCase() !== order.subject || actor === pins.approver) return null;
      if (order.profile === 'reserved') {
        const wire = { ...parent.wire, salt: BigInt(String(parent.wire.salt)) } as unknown as Delegation;
        if (parent.ref === pins.standingHash || !reservedStanding(wire, config.enforcers, step)) return null;
      }
      const key = intentDigest({ type: 'EstateIssuanceChildV1', standing: parent.ref, actor, operation: order.operation, step });
      const held = await state.kept(key) as { wire: unknown; standing: unknown } | null;
      if (held) return held;
      const child = await deriveIssuanceChild(parent, { actor, step, now: at }, sign);
      if (!child.ok) return null;
      // Kept to shortly before it ends: a read after that derives a new child, and the authority's ledger still
      // allows one issuance per operation.
      return await state.keep(key, { wire: child.wire, standing: child.standing }, child.validUntil - 30) as { wire: unknown; standing: unknown };
    },
  };
}

/** The approver's state: the kept children and the receipt ledger (object-ledger.ts). Serving plane only. */
export class EstateApproverState extends DurableObject<EstateApproverEnv> {
  #ledger() { return objectLedger((this.ctx as unknown as { storage: LedgerStorage }).storage); }
  async claim(input: { mandateRef: string; stepNonce: string; holder: string }) { return this.#ledger().claim(input); }
  async consume(keys: readonly string[]) { return this.#ledger().consume(keys); }
  async kept(key: string) { return this.#ledger().kept(key); }
  async keep(key: string, value: unknown, until: number) { return this.#ledger().keep(key, value, until); }
  async claimReceipt(jti: string, operation: string, expiresAt: number) { return this.#ledger().claimReceipt(jti, operation, expiresAt); }
  override async alarm(): Promise<void> { await this.#ledger().sweep(); }
  override async fetch(): Promise<Response> { return new Response(null, { status: 404 }); }
}

export default class EstateApprover extends WorkerEntrypoint<EstateApproverEnv> {
  readonly #env = withEstateRules(this.env);
  /** `POST https://estate-approver.internal/v1/credential-issue-grants` with the authority's approver token. Every
   *  refusal is the handler's one 403. */
  override async fetch(request: Request): Promise<Response> {
    // Account-only Email Verified (account-email/): another route, another standing approval, the same ledger object.
    if (request.url === ACCOUNT_EMAIL_URLS.grant && this.#env.ACCOUNT_EMAIL) return accountEmailGrant(request, this.#env, {
      state: () => this.#env.APPROVER_STATE.get(this.#env.APPROVER_STATE.idFromName('approver')),
      signer: () => approverKeySigner(this.#env), accredited: (q) => estateApproverPorts(this.#env).accredited(q),
    });
    try {
      return await createEstateBadgeApprover(estateApproverPorts(this.#env))(request);
    } catch {
      return Response.json({ error: 'issuer_grant_denied' }, { status: 403, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
    }
  }
}
