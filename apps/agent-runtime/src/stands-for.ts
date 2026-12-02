// MAY THIS ACTOR ACT FOR THIS ACCOUNT? — one predicate, one meaning, for every door that asks it (spec 448 §0 / rule 1;
// audit 2026-12-02 H-16, P3-6, the HOME-integration review's blocking item 1).
//
// An actor is the verified person behind a request: the subject of a verified Home session together with the credential
// that session names (the Home records the credential that actually signed: `server/_lib/signing-credential.ts`), or the
// verified asker of a run together with the credential the run checked. It may act for `account` exactly when:
//
//   self      the account IS the actor's own agent;
//   custody   the actor's credential is an on-chain custodian of the account — a passkey the account holds
//             (`hasPasskey`), an EOA it lists (`isCustodian`): a wallet, a demo persona's key, or the key service's
//             per-subject key C_sub for a custody-grade Google / YouVersion / email / phone session. An Agentic
//             Primitives agent is never a custodian (AgentAccount refuses one), so an agent address is never asked;
//   steward   the actor holds VERIFIED stewardship of the account (`stewardshipOver`, below).
//
// Where the evidence comes from never changes what it means: a stewardship wire the caller presents and one found in the
// caller's own relationships record are judged by the same check (governance shape, ERC-1271 against the account,
// unrevoked); custody is always read from the chain, never from the request. Nothing else counts — not a role a row
// claims, not a name, not an address a body names.
import type { Address, Hex } from 'viem';
import { deriveStanding, relationshipRows, type StandingDeps } from '@agenticprimitives/context';

/** The credential behind a verified session or run. */
export type ActorCredential = { kind: 'eoa'; address: Address } | { kind: 'passkey'; digest: Hex };

export interface Actor {
  /** The actor's own agent (the session's subject, the run's verified asker). */
  sa: Address;
  /** The credential that proved the actor, when one is known. Without it the custody clause cannot hold. */
  credential?: ActorCredential | null;
}

export type StewardshipDeps = Pick<StandingDeps, 'readSubjectRecord' | 'verifyStewardship' | 'context'>;

export interface MayActForDeps {
  isCustodian(account: Address, eoa: Address): Promise<boolean>;
  hasPasskey(account: Address, credentialIdDigest: Hex): Promise<boolean>;
  stewardship: StewardshipDeps;
}

export type MayActFor = { ok: true; by: 'self' | 'custody' | 'steward'; because: string } | { ok: false; because: string };

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const lc = (s: string) => s.toLowerCase();

/** The credential a verified Home session names, as the Home names it (`server/_lib/session-custody.ts`): only a
 *  custody-grade principal has one. A wallet / demo persona session its EOA; a passkey session its credentialIdDigest;
 *  a custody-grade OIDC / email / phone session the key service's C_sub, derived from that same session by
 *  `keyServiceCustodian` (absent, or unable to derive ⇒ none). A login-grade session has none. */
export async function sessionCredentialOf(
  principal: { kind: string; id: string; role?: string } | undefined,
  keyServiceCustodian?: () => Promise<Address | null>,
): Promise<ActorCredential | null> {
  if (!principal || principal.role !== 'custody-grade') return null;
  if (principal.kind === 'siwe-eoa') {
    const a = principal.id.match(/0x[0-9a-fA-F]{40}$/)?.[0];
    return a ? { kind: 'eoa', address: lc(a) as Address } : null;
  }
  if (principal.kind === 'passkey') return /^0x[0-9a-fA-F]{64}$/.test(principal.id) ? { kind: 'passkey', digest: lc(principal.id) as Hex } : null;
  if (principal.kind === 'oidc' && keyServiceCustodian) {
    const c = await keyServiceCustodian().catch(() => null);
    return c && ADDR.test(c) ? { kind: 'eoa', address: lc(c) as Address } : null;
  }
  return null;
}

/** Does `credential` custody `account` on chain? An unreadable chain is "no". */
export async function credentialCustodies(deps: Pick<MayActForDeps, 'isCustodian' | 'hasPasskey'>, account: Address, credential: ActorCredential): Promise<boolean> {
  try {
    return credential.kind === 'eoa'
      ? (await deps.isCustodian(account, credential.address)) === true
      : (await deps.hasPasskey(account, credential.digest)) === true;
  } catch {
    return false;
  }
}

/**
 * IS `person` A VERIFIED STEWARD OF `owner`? Two answers count, each CONFIRMED ON CHAIN:
 *
 *   direct   a stewardship wire from `owner` to the person — presented by the caller, or held on the person's own record
 *            of `owner` — that is governance-shaped, valid under the owner's ERC-1271 and unrevoked (`deriveStanding`).
 *   through  `owner` was chartered under a parent P (the person's own record of the charter names P and carries the
 *            grant `owner → P` the owner approved at birth), that grant verifies on chain, AND the person is a direct
 *            steward of P: a steward of an organization stewards what the organization chartered (a team, its publisher
 *            service), and nobody had to mint a second wire. One hop, no further.
 *
 * A routed ask never reads the asker's tree (spec 366 R3), so routed stewardship comes only from a presented wire.
 */
export async function stewardshipOver(deps: StewardshipDeps, person: string, owner: string, presented: readonly unknown[] = []): Promise<{ steward: boolean; because: string }> {
  const p = lc(person);
  const o = lc(owner);
  const direct = await deriveStanding(deps, { principal: p as Address, subject: o as Address, ...(presented.length ? { presented: [...presented] as never } : {}) });
  if (direct.relation === 'steward') return { steward: true, because: direct.because };
  if (!deps.readSubjectRecord || !deps.verifyStewardship || deps.context?.routed) return { steward: false, because: direct.because };
  const row = relationshipRows(await deps.readSubjectRecord(p, 'relationships.data')).find((r) => r.agent === o);
  const parent = row?.parent?.toLowerCase();
  const wire = row?.stewardshipDelegation as { delegator?: string; delegate?: string } | undefined;
  if (!row || !parent || parent === p || !wire) return { steward: false, because: direct.because };
  if (lc(wire.delegator ?? '') !== o || lc(wire.delegate ?? '') !== parent) return { steward: false, because: `your record of ${row.name} carries no grant from it to the agent it names as its parent` };
  const chartered = await deps.verifyStewardship({ org: o as Address, person: parent as Address, wire }).catch(() => false);
  if (!chartered) return { steward: false, because: `${row.name}'s grant to ${parent} does not verify on chain` };
  const up = await deriveStanding(deps, { principal: p as Address, subject: parent as Address });
  return up.relation === 'steward'
    ? { steward: true, because: `you steward ${parent}, and ${row.name} is chartered under it by a grant that verifies on chain` }
    : { steward: false, because: `${row.name} is chartered under ${parent}, and ${up.because}` };
}

/** The predicate. `presented` are stewardship wires the caller handed over (judged exactly like a held one). */
export async function mayActFor(deps: MayActForDeps, actor: Actor, account: string, presented: readonly unknown[] = []): Promise<MayActFor> {
  if (!ADDR.test(account) || !ADDR.test(actor.sa)) return { ok: false, because: 'no account, or no verified actor' };
  const a = lc(account) as Address;
  if (lc(actor.sa) === a) return { ok: true, by: 'self', because: 'this is your own agent' };
  if (actor.credential && (await credentialCustodies(deps, a, actor.credential))) return { ok: true, by: 'custody', because: 'the credential you signed in with custodies this agent on chain' };
  const s = await stewardshipOver(deps.stewardship, actor.sa, a, presented.filter(Boolean)).catch((e: unknown) => ({ steward: false, because: `your standing could not be read (${e instanceof Error ? e.message : String(e)})` }));
  return s.steward ? { ok: true, by: 'steward', because: s.because } : { ok: false, because: s.because };
}
