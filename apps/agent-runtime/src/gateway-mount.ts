// MOUNTING `PrincipalGatewayDO` — one op, co-resident, vault-injected (ADR-0055 amendment).
//
// The gateway is the target serving plane; `InteractionsDO` is the one that serves today. This is the
// first live traffic to reach the gateway, and it is deliberately ONE READ, so the thing being proven is
// narrow: that the gateway's storage seam diverts on a real request path, not merely in a test.
//
// WHY CO-RESIDENT AND NOT A SECOND DO BINDING. A new `durable_objects` binding would give every principal
// a SECOND addressable DO alongside their `InteractionsDO` — two serving planes for one principal, each
// with its own ordering and its own idea of what has been seen. That is the drift this migration exists to
// end, so it would be a strange way to begin it. Constructed here against the SAME
// `state.storage` trust domain, the gateway is a co-resident object (which is how spec 316 §4.0 describes
// it) and no principal gains a second home. It is also why this is REVERSIBLE: deleting the op deletes the
// mount, with no migration tag to unwind and no addressable object left stranded.
//
// WHAT IT COSTS, SAID PLAINLY. Constructing the gateway runs the `CREATE TABLE IF NOT EXISTS` of every
// store it owns. Those tables are real, and they appear in the InteractionsDO of any principal who calls
// the op — empty, but present. `mountGateway` is therefore LAZY: nothing is constructed until the op runs.
//
// WHAT DOES **NOT** MOVE. The record stays in the owner's MCP vault. The vault seam is injected, so the
// gateway's own DO-SQL vault is never constructed and nothing durable and private lands DO-local — the
// whole point of the amendment. What the gateway contributes is its serving-plane machinery: the cached
// authority verdict and the single-use request id. Both are squarely on the DO-local side of the table
// (caches, request ids), and losing them is a rebuild, never a bereavement.

import type { AuthorityVerdict, GatewayAuthenticator, GatewayCallerIdentity, GatewayDeps } from '@agenticprimitives/fabric/cloudflare';
import { custodyKeyOf, isConfirmedEvidence, type ActAuthorityReads, type ChainAuthorityReader } from '@agenticprimitives/chain-state';
import { createToolRegistry, buildVaultTools } from '@agenticprimitives/fabric/cloudflare';
import type { DekWrapper, Vault } from '@agenticprimitives/vault';

/**
 * The KEK wrapper the gateway asks for before every tool run.
 *
 * It is UNREACHABLE by construction: `wrapperFor` feeds it to `this.vault(wrapper)`, and an injected vault
 * ignores its argument. So the only way any method here runs is if the injection stopped diverting and the
 * gateway fell back to its own DO-SQL vault — at which point person records would be being written
 * DO-local, silently, and a wrapper that quietly produced a working key would let that happen invisibly.
 *
 * It throws instead. A loud failure on a path that must never execute is worth more than a plausible
 * value: the fallback this guards against is not an outage, it is a custody change nobody decided on, and
 * an outage is the far better way to find out about it.
 */
export function unreachableWrapper(): DekWrapper {
  // Throws SYNCHRONOUSLY, though the interface returns a promise. Deliberate: a rejected promise can be
  // absorbed by an unrelated `.catch()` somewhere up the chain, and being quietly absorbed is the one
  // outcome this must not have. Every real caller `await`s it, so the throw propagates identically.
  const refuse = (): never => {
    throw new Error(
      'PrincipalGatewayDO asked for a DEK wrapper — the injected vault should have made this unreachable. ' +
        'Reaching it means the gateway is about to use its own DO-SQL vault, which would put durable ' +
        'private records DO-local (ADR-0055 amendment).',
    );
  };
  return { generateSessionDataKey: refuse, decryptSessionDataKey: refuse } as unknown as DekWrapper;
}

export interface MountedGatewayInput {
  /** The MCP-backed vault port for this grant — `InteractionsDO.vaultFor(grant)`. THE seam that matters. */
  vault: Vault;
  /**
   * The app's FULL delegation verification, already run. The gateway's `verifyToken` is the cold path that
   * produces the args-independent verdict (A); here the app has done that verification with its own
   * machinery, so this adapts the result rather than re-implementing it. Returning `null` is a refusal.
   */
  verify: (token: string) => Promise<AuthorityVerdict | null>;
  /**
   * aims-w2 H3 (spec 450 §4.2 R2) — the chain the gateway's warm lane re-reads the principal's custody and the
   * delegation's revocation against (fabric builds its own observation cache from it: fresh for an act, private-read
   * freshness for a read). REQUIRED: without it `invokeFast` refuses (`authority_reader_not_configured`).
   */
  authority: { reader: ChainAuthorityReader; deployment: string };
  /**
   * Spec 445 §3.4 (fabric audit DATA-3) — WHO IS CALLING, for the gateway's INGRESS (`fetch`, `deliver`,
   * `receiveDelivery`, `postToChannel`, `joinChannel`, `applyEvent`, …). Build it with `mountedAuthenticator`.
   *
   * NOT NEEDED BY THE ONE OP MOUNTED TODAY: `inbox.get` calls `verifyAndCache` + `invokeFast`, which take a
   * verdict and never an `AuthenticatedCaller`. Omitted ⇒ the gateway refuses every ingress
   * (`authenticator_not_configured`), which is the right state while no ingress op is on the adoption ladder.
   * An ingress op that climbs to `shadow` MUST pass this, from the admission `InteractionsDO` already ran.
   */
  authenticate?: GatewayAuthenticator;
}

/** What `InteractionsDO` established about the request it is serving, before it reaches the gateway. */
export interface AdmittedGatewayCaller {
  /** The agent PRESENTING the request (0x): the verified Home session's subject, or — for an in-Worker
   *  internal op — the verified wire's delegate. NEVER a field of the request body. */
  actor: string;
  /** The lane this op rides, from the op → tier table the mount keeps (never from the request). */
  tier: GatewayCallerIdentity['tier'];
}

/**
 * The gateway's `authenticate` port for a mount inside `InteractionsDO` (spec 445 §3.4, DATA-3).
 *
 * A co-resident gateway receives no request of its own: `InteractionsDO` has already run application
 * authentication, canonical resolution and admission for the request it is serving (ADR-0057) and knows three
 * facts. This hands them over and adds nothing:
 *
 *   principal  THIS object's own agent — the address the Durable Object is named by, as CAIP-10. Never the
 *              grant's delegator by itself and never a body field: the object answers for one principal.
 *   actor      who presented the request — the session subject, or the verified wire's delegate.
 *   tier       by op, from the mount's table — `communication` for a delivery or a post, `execution-fast`
 *              for a read served on the warm path, `execution-orchestrated` for an orchestrated write.
 *
 * `admitted` is a FUNCTION read at call time, so one mount cannot carry an earlier request's caller into a
 * later one; it returns null when the request was not admitted, and so does a malformed address or tier —
 * the gateway then refuses (`unauthenticated`). The `Request` the port is handed is not read: nothing in it
 * was verified by this path, and reading it would be the client-asserted identity DATA-3 removed.
 */
export function mountedAuthenticator(input: { chainId: number; principal: string; admitted: () => AdmittedGatewayCaller | null }): GatewayAuthenticator {
  const isAddr = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
  const caip = (a: string) => `eip155:${input.chainId}:${a.toLowerCase()}`;
  const TIERS: ReadonlyArray<GatewayCallerIdentity['tier']> = ['communication', 'execution-fast', 'execution-orchestrated'];
  return async () => {
    if (!Number.isInteger(input.chainId) || input.chainId <= 0 || !isAddr(input.principal)) return null;
    const who = input.admitted();
    if (!who || !isAddr(who.actor) || !TIERS.includes(who.tier)) return null;
    return { principal: caip(input.principal), actor: caip(who.actor), tier: who.tier } as GatewayCallerIdentity;
  };
}

/**
 * Build the `GatewayDeps` for a mounted, vault-injected gateway.
 *
 * `exchangeStore` / `interactionStore` are deliberately NOT injected and therefore DO-local — which is
 * allowed only because this op touches neither. The moment an op reaches the exchange stream, the three
 * conditions in the amendment come due (vault-first write, a rebuild in code, a test that wipes and
 * rebuilds), and they are not met yet. Mounting a read that needs none of it is what keeps this step
 * honest rather than a foot in the door.
 */
export function buildMountedGatewayDeps(input: MountedGatewayInput): GatewayDeps {
  return {
    authority: input.authority,
    async verifyToken(token: string) {
      return input.verify(token);
    },
    async wrapperFor() {
      return unreachableWrapper();
    },
    tools: createToolRegistry(buildVaultTools()),
    vault: () => input.vault,
    ...(input.authenticate ? { authenticate: input.authenticate } : {}),
  };
}

/**
 * THE COLD PATH'S VERDICT (A) for one grant (aims-w2 H3; fabric alpha.43 `AuthorityVerdict`). Signature, then
 * revocation — both, because either alone is a weaker claim, and this verdict is about to be CACHED. Each read is an
 * ACT read (fresh) and must be CONFIRMED: a fail-closed read answers nothing here. The verdict carries the signature
 * observation it rests on and the principal's custody key at that read, so a custody rotation makes it unreachable.
 */
export async function coldVerdictFor(
  reads: ActAuthorityReads,
  grant: { delegator: string; delegate: string; signature: string },
  binding: { delegationHash: `0x${string}`; chainId: number; manager: string; deploymentEpoch: string },
  /** w2 defect 1 — is this principal an account whose implementation has NO custody epoch (served as epoch 0 on a
   *  development estate)? Its verdict is never minted: a cached verdict is invalidated only by an epoch move, and this
   *  account's epoch can never move — the gateway would hold it until its own expiry. (`InteractionsDO` serves it.) */
  opts: { epochless?: (principal: string) => boolean } = {},
): Promise<AuthorityVerdict | null> {
  const principal = grant.delegator.toLowerCase() as `0x${string}`;
  const sig = await reads.verifySignature({ signer: principal, digest: binding.delegationHash, signature: grant.signature as `0x${string}` }).catch(() => null);
  if (!sig || !sig.valid || !isConfirmedEvidence(sig.observation) || sig.observation.codeClass === null) return null;
  if (opts.epochless?.(principal)) return null;
  const rev = await reads.isDelegationRevoked(principal, binding.delegationHash).catch(() => null);
  if (!rev || !isConfirmedEvidence(rev.observation) || rev.revoked) return null; // unreadable revocation is a refusal
  if (sig.observation.chainId !== binding.chainId) return null;
  return {
    principal,
    sessionKey: grant.delegate.toLowerCase(),
    delegationHash: binding.delegationHash,
    deploymentEpoch: binding.deploymentEpoch,
    custodyEpoch: custodyKeyOf(sig.observation),
    manager: binding.manager.toLowerCase(),
    chainId: binding.chainId,
    observation: sig.observation,
  };
}
