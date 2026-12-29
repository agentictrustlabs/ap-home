// THE EVIDENCE AUTHORITY'S POLICY FOR THE ESTATE'S CREDENTIAL TYPES, as a private Worker (Ring 0 spec 465 §6.2.3
// "Where it runs": "the authority's policy [is a Worker] in the operator's account, with a Durable Object for the
// ledger. The evidence signature stays off Cloudflare").
//
// Reached only by service binding: the estate runtime's `ESTATE_CREDENTIAL_EVIDENCE`. It has no route and no public
// hostname. It runs the SAME policy the Node authority runs (authority.ts `createEvidenceAuthority`), for orders of
// kind `estate-membership` only, over ports that are this Worker's own:
//
//   grant            the approver Worker (`ESTATE_APPROVER`), under this Worker's approver token: the child, the
//                    standing wire and what the approver read;
//   checks           the delegation chain on chain now (the standing wire approved by the issuer agent and unrevoked),
//                    through THIS Worker's chain reader at the town's verified head;
//   estateEvidence   the row's evidence again: custody through this Worker's reader; a mailbox receipt through this
//                    Worker's pinned verifier, spent in this Worker's ledger;
//   uses, consume    the ledger object: one issuance per child, per approved order and per operation;
//   estateSignature  the issuing signature, asked of the estate station's process on the operator's host over the
//                    private network binding (estate-evidence-broker.ts). The station checks the badge, custody or
//                    the receipt, and both wires again, signs the evidence and asks the key service itself. The
//                    answer is a signature over one credential; no token comes back.
//
// WHAT IT HOLDS. Its own chain reader, its approver token, its station caller. It holds no evidence key, no
// key-service caller of any kind and no key that signs a delegation: alone it can decide and cannot sign.
import { reservedVerifier } from '../reserved-evidence.js';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import type { Address } from 'viem';
import { hashDelegation, type Delegation, type MethodAuthorizationChecks } from '@agenticprimitives/delegation';
import { custodyEpochAbi, isRevokedAbi, universalSignatureValidatorAbi } from '@agenticprimitives/chain-state-viem';
import { ACCOUNT_EMAIL_URLS, accountEmailIssue, type AccountEmailEnv } from '../account-email/workers.js';
import { mailboxEvidencePorts, type MailboxReceiptPinEnv } from '../estate-mailbox-receipt.js';
import type { EstateEvidencePorts, MembershipCustody } from '../estate-credential-types.js';
import { privateCredentialJson } from '../private-credential-service.js';
import { authorityConfig, createEvidenceAuthority, type EstateEvidenceRequest, type ReleasePorts } from './authority.js';
import { liveChecksOver } from './chain.js';
import { ESTATE_AUTHORITY_ORIGIN } from './client.js';
import { callBroker, type Bridge } from './email-transport.js';
import { withEstateRules } from './estate-rules.js';
import { issuerGrant } from './grants.js';
import { ledgerPorts, objectLedger, type LedgerObject, type LedgerStorage } from './object-ledger.js';
import { chainJudgement, custodyCall, operatorBatch, operatorChain, type OperatorChainEnv } from './operator-chain.js';
import { stageClock } from './stage-clock.js';

interface ObjectNamespace<T> { idFromName(name: string): unknown; get(id: unknown): T }

export interface EstateAuthorityEnv extends OperatorChainEnv, MailboxReceiptPinEnv, Bridge, AccountEmailEnv {
  /** This authority's configuration (JSON, `authorityConfig`): tenant, chain, evidence issuer and audience,
   *  enforcers, the estate facets with their badge AND standing pins, and the issuer caller. Data, not a secret. */
  AUTHORITY_CONFIG: string;
  UNIVERSAL_SIGNATURE_VALIDATOR: string;
  /** The approver Worker (`entrypoint` default), and this Worker's token for it (secret). */
  ESTATE_APPROVER: { fetch(request: Request): Promise<Response> };
  APPROVER_TOKEN: string;
  /** This Worker's ledger object. */
  AUTHORITY_LEDGER: ObjectNamespace<LedgerObject>;
}

export const AUTHORITY_ORIGIN = ESTATE_AUTHORITY_ORIGIN;
const APPROVER_ORIGIN = 'https://estate-approver.internal';
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const denied = () => Response.json({ error: 'evidence_denied' }, { status: 403, headers });

/** The ports this Worker cannot be given by a variable. Injected by the tests; built from the bindings otherwise. */
export interface EstateAuthorityOverrides {
  now?(): number;
  checks?(): Promise<MethodAuthorizationChecks>;
  custodies?: NonNullable<EstateEvidencePorts['custodies']>;
  ownsName?: NonNullable<EstateEvidencePorts['ownsName']>;
  reserved?: EstateEvidencePorts['reserved'];
  /** The estate station's answer. Default: the station over this Worker's private binding. */
  estateSignature?(request: EstateEvidenceRequest): Promise<string>;
}

/** The policy's ports from this Worker's settings. Throws when a setting is missing or malformed. */
export function estateAuthorityPorts(env: EstateAuthorityEnv, over: EstateAuthorityOverrides = {}): ReleasePorts {
  const config = authorityConfig.parse(JSON.parse(env.AUTHORITY_CONFIG));
  const approverToken = env.APPROVER_TOKEN?.trim();
  if (!approverToken || typeof env.ESTATE_APPROVER?.fetch !== 'function' || !env.AUTHORITY_LEDGER) throw Error('authority_not_configured');
  const validator = env.UNIVERSAL_SIGNATURE_VALIDATOR as Address;
  if (!over.checks && !/^0x[0-9a-fA-F]{40}$/.test(validator ?? '')) throw Error('authority_not_configured');
  const ledger = ledgerPorts(env.AUTHORITY_LEDGER.get(env.AUTHORITY_LEDGER.idFromName('authority')));
  const chain = () => ({ port: operatorChain(env, config.chainId), batch: operatorBatch(env) });
  const mailbox = mailboxEvidencePorts(env, ledger.receipts);
  const absent = async (): Promise<never> => { throw Error('evidence_denied'); };
  return {
    config: () => config,
    now: over.now ?? (() => Math.floor(Date.now() / 1000)),
    uses: ledger.uses, consume: ledger.consume,
    // Estate orders only, and an estate judgement reads through `estateJudgement`.
    checks: absent,
    estateJudgement: () => {
      // One verified head per judgement; every read of that judgement is pinned to it.
      const head = chainJudgement(chain);
      if (!over.checks || !over.custodies) head.begin();
      // Built when the head arrives, so its age is judged against the moment it was taken.
      const live = over.checks ? undefined : head.client().then((client) => liveChecksOver(config, validator, 'issuer', client));
      live?.catch(() => undefined);
      return {
        checks: over.checks ?? (() => live!),
        custodies: over.custodies ?? head.custodies, ownsName: over.ownsName ?? head.ownsName,
        ahead({ order, approval, mandate, standing }) {
          const { delegationManager } = config.enforcers;
          const [child, parent] = [mandate, standing].map((w) => hashDelegation(w as Delegation, config.chainId, delegationManager)) as [`0x${string}`, `0x${string}`];
          const custody = (approval as { connection?: { credential?: MembershipCustody } } | null)?.connection?.credential;
          head.ahead({
            codes: [mandate.delegator, standing.delegator],
            calls: [
              ...(custody ? [custodyCall(order.member, custody)] : []),
              ...[child, parent].map((digest) => ({ address: delegationManager, abi: isRevokedAbi, functionName: 'isRevoked', args: [digest] })),
              { address: standing.delegator, abi: custodyEpochAbi, functionName: 'custodyEpoch', args: [] },
              { address: validator, abi: universalSignatureValidatorAbi, functionName: 'isValidSig', args: [mandate.delegator, child, mandate.signature] },
              { address: validator, abi: universalSignatureValidatorAbi, functionName: 'isValidSig', args: [standing.delegator, parent, standing.signature] },
            ],
          });
        },
        settled: head.settled,
      };
    },
    grant: (id, intent) => issuerGrant(APPROVER_ORIGIN, approverToken, id, intent,
      (url, init) => env.ESTATE_APPROVER.fetch(new Request(url, init))),
    estateEvidence: { ...(mailbox ? { mailbox } : {}), reserved: over.reserved ?? (order => reservedVerifier(env)(order)) },
    estateSignature: over.estateSignature ?? (async (request) => {
      const out = await callBroker(env, 'issue', request);
      if (typeof out.signature !== 'string' || Object.keys(out).length !== 1) throw Error('evidence_denied');
      return out.signature;
    }),
    // This Worker holds no evidence key and serves no presentation: none of these is ever reached for an estate order.
    signer: { kid: 'none', sign: absent }, device: absent, deviceGrant: absent,
  };
}

/** One request: the same contract as the Node authority's one endpoint, for estate orders only. */
export async function estateAuthorityRequest(request: Request, ports: () => ReleasePorts): Promise<Response> {
  const stages = stageClock('authority');
  let ok = false;
  try {
    const token = /^Bearer ([\w-]{43,256})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token || request.method !== 'POST' || request.url !== AUTHORITY_ORIGIN + '/v1/credential-evidence' ||
        ['cookie', 'origin', 'sec-fetch-site'].some(name => request.headers.has(name))) return denied();
    const body = await privateCredentialJson(request, 96 * 1024) as { request?: { kind?: unknown } } | null;
    // Every other kind of order belongs to the authority that holds the evidence key.
    if (body?.request?.kind !== 'estate-membership') return denied();
    const answer = await createEvidenceAuthority({ ...ports(), stages })(token, body);
    ok = true;
    return Response.json(answer, { headers });
  } catch (e) {
    // No request, proof, credential, issuer or upstream error text in a log or an answer. The log gets the refusal's
    // own fixed word when it has one (`issuer_grant_denied`, `authority_offline`, `evidence_denied`, ...), and for a
    // shape refusal the field names; the answer is the one denial.
    console.warn(JSON.stringify({ kind: 'estate_authority_refused',
      ...(e instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(e.message) ? { error: e.message } : {}),
      ...(Array.isArray((e as { issues?: unknown })?.issues) ? { shape: ((e as { issues: Array<{ path?: unknown[]; code?: unknown }> }).issues)
        .slice(0, 8).map((i) => (Array.isArray(i.path) ? i.path.filter((k) => typeof k === 'string' || typeof k === 'number').join('.') : '') + ':' + String(i.code).slice(0, 32)) } : {}) }));
    return denied();
  } finally {
    stages.end(ok);
  }
}

/** The authority's ledger (object-ledger.ts): mandate uses, spent orders and operations, spent receipts. */
export class EstateAuthorityLedger extends DurableObject<EstateAuthorityEnv> {
  #ledger() { return objectLedger((this.ctx as unknown as { storage: LedgerStorage }).storage); }
  async claim(input: { mandateRef: string; stepNonce: string; holder: string }) { return this.#ledger().claim(input); }
  async consume(keys: readonly string[]) { return this.#ledger().consume(keys); }
  async kept(key: string) { return this.#ledger().kept(key); }
  async keep(key: string, value: unknown, until: number) { return this.#ledger().keep(key, value, until); }
  async claimReceipt(jti: string, operation: string, expiresAt: number) { return this.#ledger().claimReceipt(jti, operation, expiresAt); }
  override async alarm(): Promise<void> { await this.#ledger().sweep(); }
  override async fetch(): Promise<Response> { return new Response(null, { status: 404 }); }
}

export default class EstateAuthority extends WorkerEntrypoint<EstateAuthorityEnv> {
  readonly #env = withEstateRules(this.env);
  /** `POST https://credential-evidence.internal/v1/credential-evidence` with the runtime's issuer caller token. */
  override async fetch(request: Request): Promise<Response> {
    // Account-only Email Verified (account-email/): another route, another standing approval, the same ledger object.
    if (request.url === ACCOUNT_EMAIL_URLS.issue && this.#env.ACCOUNT_EMAIL)
      return accountEmailIssue(request, this.#env, { state: () => this.#env.AUTHORITY_LEDGER.get(this.#env.AUTHORITY_LEDGER.idFromName('authority')) });
    return estateAuthorityRequest(request, () => estateAuthorityPorts(this.#env));
  }
}
