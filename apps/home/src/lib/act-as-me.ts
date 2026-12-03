// ACT-AS-ME (spec 397 §11) — THE SECOND TEMPLATE a Home MCP client may hold, beside ask-as-me, and what it adds: a
// SET of standing wires, ONE PER ACT CAPABILITY the person checked from her compiled playbook, each from her (or,
// for a payment, from her treasury — assets live only in treasuries) to the client's ACT key, caveated to that one
// capability selector and a 30-day window; a payment wire carries its payee, asset and cap. No intent binding: a
// standing wire is a capability, not a mandate (`verifyMandateForStep` refuses it alone), and nothing acts on it
// directly — the Worker DERIVES a mandate bound to a parked run's intent from it, and her agent verifies that
// chain as it verifies a mandate she signed here.
//
// ONE CEREMONY SIGNS THE SET: a demo persona or a KMS custodian signs each digest (prompt-free); a passkey approves
// every digest of ONE delegator in one batch (`approveGrantHashes`) and the wires carry the approved-hash sentinel
// — a person and her treasury are two delegators, so a payment wire is a second prompt, never a hidden one.
// Browser- and server-safe: no fetch here; the signer is injected.
import { buildStandingWire, signedStandingWire, type StandingWireV1 } from '@agenticprimitives/delegation';
import type { AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';
import type { Address, Hex } from '@agenticprimitives/types';
import { CHAIN_ID, CONTRACTS } from './chain';
import { APPROVED_HASH_SENTINEL } from './delegation';
import { formatUnits, parseUnits } from 'viem';
import { COINS, type Coin } from './coins';
import { STANDING_APPROVAL_TYPE, standingApprovalDigest, type StandingApprovalBodyV1, type StandingApprovalV1 } from '@ap-home/shared/standing-approval';

export const ACT_TEMPLATE = 'act-as-me' as const;
export const ACT_VALIDITY_SECONDS = 60 * 60 * 24 * 30;
export const PAYMENT_CAPABILITY = 'treasury.payment.execute' as const;

/** One checked line of the consent: a capability, and for a payment its bounds. */
export interface ActChoice {
  capability: string;
  /** Required for `treasury.payment.execute`: HER treasury (the delegator), one payee, one asset, the cap in atomic units. */
  payment?: { treasury: Address; payee: Address; asset: Address; maxAmount: bigint };
}

/** The act capabilities a playbook offers: every tool with a capability that is not a read and not an instruction. */
export function actCapabilitiesOf(definition: Pick<AgentHarnessDefinitionV1, 'tools'> | null | undefined): Array<{ id: string; description: string; risk: string }> {
  const out = new Map<string, { id: string; description: string; risk: string }>();
  for (const t of definition?.tools ?? []) {
    if (!t.capability?.id || !t.risk || t.risk === 'informational' || t.execution === 'instruction') continue;
    if (!out.has(t.capability.id)) out.set(t.capability.id, { id: t.capability.id, description: t.description, risk: t.risk });
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function enforcers() {
  return {
    delegationManager: CONTRACTS.delegationManager, timestamp: CONTRACTS.timestampEnforcer,
    allowedTargets: CONTRACTS.allowedTargetsEnforcer, allowedMethods: CONTRACTS.allowedMethodsEnforcer,
    value: CONTRACTS.valueEnforcer, payment: CONTRACTS.paymentEnforcer, digestBinding: CONTRACTS.digestBindingEnforcer,
  };
}

/** The UNSIGNED set: one standing wire per choice, grouped by the delegator that must sign. */
/** A standing wire as the Home hands it over: with her person's STANDING APPROVAL when the wire is her treasury's. */
export type ActWire = StandingWireV1 & { approval?: StandingApprovalV1 };

/**
 * THE SECOND VOICE FOR A TREASURY ACT (spec 397 §11 × spec 448 rule 6; audit M-1). A payment wire is signed by her
 * TREASURY — the chain's root — and a root is never its own second party, so the high-risk payment's approval is HER
 * PERSON's: alongside each such wire the set carries an approval body bound to the wire's digest, its payee, asset and
 * cap, and its expiry, which her person account signs in the same ceremony. A wire she signs herself (her own act) needs
 * none: there is no second voice to give, and none is invented.
 */
export function buildActAsMeSet(person: Address, actDelegate: Address, choices: readonly ActChoice[]): { standing: StandingWireV1[]; byDelegator: Map<string, Hex[]>; approvals: Array<{ wireRef: string; body: StandingApprovalBodyV1; digest: Hex }> } {
  if (choices.length === 0) throw new Error('check at least one act');
  if (/^0x0{40}$/i.test(CONTRACTS.digestBindingEnforcer)) throw new Error('This deployment cannot grant an act wire: the enforcer that binds authority to one request is not deployed here.');
  const seen = new Set<string>();
  const standing: StandingWireV1[] = [];
  const byDelegator = new Map<string, Hex[]>();
  const approvals: Array<{ wireRef: string; body: StandingApprovalBodyV1; digest: Hex }> = [];
  for (const c of choices) {
    if (seen.has(c.capability)) throw new Error(`${c.capability} is listed twice — one wire per capability`);
    seen.add(c.capability);
    const isPayment = c.capability === PAYMENT_CAPABILITY;
    if (isPayment && !c.payment) throw new Error('a payment wire needs your treasury, the payee, the asset and a cap');
    const delegator = isPayment ? c.payment!.treasury : person;
    const { standing: s } = buildStandingWire({
      template: ACT_TEMPLATE, delegator, delegate: actDelegate, capability: c.capability,
      ...(isPayment ? { payment: { payee: c.payment!.payee, asset: c.payment!.asset, maxAmount: c.payment!.maxAmount } } : {}),
      validForSeconds: ACT_VALIDITY_SECONDS, enforcers: enforcers() as never, chainId: CHAIN_ID, delegationManager: CONTRACTS.delegationManager,
    });
    standing.push(s);
    const k = delegator.toLowerCase();
    byDelegator.set(k, [...(byDelegator.get(k) ?? []), s.ref]);
    if (isPayment && delegator.toLowerCase() !== person.toLowerCase()) {
      const body: StandingApprovalBodyV1 = {
        type: STANDING_APPROVAL_TYPE, wireRef: s.ref.toLowerCase(), capability: c.capability,
        payee: c.payment!.payee.toLowerCase(), asset: c.payment!.asset.toLowerCase(), maxAmount: c.payment!.maxAmount.toString(),
        validUntil: Number(s.requirement.validUntil), approver: person.toLowerCase(),
      };
      const digest = standingApprovalDigest(body);
      approvals.push({ wireRef: body.wireRef, body, digest });
      const pk = person.toLowerCase();
      byDelegator.set(pk, [...(byDelegator.get(pk) ?? []), digest]);
    }
  }
  return { standing, byDelegator, approvals };
}

export type ActSetSigner =
  /** Prompt-free custodians (a demo persona, a KMS key): sign every digest, one by one, for its delegator. */
  | { mode: 'each'; sign: (delegator: Address, digest: Hex) => Promise<Hex> }
  /** A passkey: ONE batch per delegator approves its digests on chain; the wires carry the sentinel. */
  | { mode: 'batch'; approve: (delegator: Address, digests: Hex[]) => Promise<void> };

/** Sign the set the way the custodian can; the wires come back ready for the Home's `/oidc/grant`. */
export async function signActAsMeSet(set: ReturnType<typeof buildActAsMeSet>, signer: ActSetSigner): Promise<ActWire[]> {
  const approvalOf = (wireRef: string) => set.approvals.find((a) => a.wireRef === wireRef.toLowerCase());
  if (signer.mode === 'each') {
    const out: ActWire[] = [];
    for (const s of set.standing) {
      const a = approvalOf(s.ref);
      const approval = a ? { ...a.body, signature: await signer.sign(a.body.approver as Address, a.digest) } : undefined;
      out.push({ ...signedStandingWire(s, await signer.sign(String(s.wire.delegator) as Address, s.ref)), ...(approval ? { approval } : {}) });
    }
    return out;
  }
  // One batch per delegator approves its digests on chain — her person's batch carries the standing approvals.
  for (const [delegator, digests] of set.byDelegator) await signer.approve(delegator as Address, digests);
  return set.standing.map((s) => { const a = approvalOf(s.ref); return { ...signedStandingWire(s, APPROVED_HASH_SENTINEL), ...(a ? { approval: { ...a.body, signature: APPROVED_HASH_SENTINEL } } : {}) }; });
}

/** The coin record for an asset this Home knows (address, symbol, decimals), or null. */
export function coinFor(asset: string | undefined): Coin | null {
  const a = (asset ?? '').toLowerCase();
  return COINS.find((c) => c.address.toLowerCase() === a) ?? null;
}

/** A cap typed in whole units ("5", "2.5") as atomic units of `coin`, exactly (string arithmetic, never a float), or
 *  null when it is not a positive amount the coin can express (audit 2026-12-02 P6-4). */
export function capUnits(text: string, coin: Pick<Coin, 'decimals'>): bigint | null {
  const t = text.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(t);
  if (!m || (m[2]?.length ?? 0) > coin.decimals) return null;
  const v = parseUnits(t, coin.decimals);
  return v > 0n ? v : null;
}

/** Plain words for a wire's bounds, for the consent and the Connected pane — in the decimals and symbol of the asset
 *  the wire names, read from this Home's coin record (never an assumed 6 / USDC). */
export function actWireWords(s: { capability: string; requirement: { limits?: Record<string, unknown> } }): string {
  const lim = s.requirement.limits as { payee?: string; maxAmount?: string; asset?: string } | undefined;
  if (s.capability === PAYMENT_CAPABILITY && lim?.maxAmount) {
    const coin = coinFor(lim.asset);
    const amount = coin ? `${formatUnits(BigInt(lim.maxAmount), coin.decimals)} ${coin.symbol}` : `${lim.maxAmount} atomic units of ${lim.asset ?? 'an unknown asset'}`;
    return `pay ${lim.payee ? `${lim.payee.slice(0, 6)}…${lim.payee.slice(-4)}` : 'the named payee'} up to ${amount} per payment`;
  }
  return s.capability;
}
