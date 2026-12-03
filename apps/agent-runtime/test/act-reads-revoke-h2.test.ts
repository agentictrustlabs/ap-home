// aims-w2 H2 (spec 450 §4.1 "an act re-reads: policy 0"; §15 observed checks). The 20 s CHAIN_PROOF memo let a
// revoked mandate act again inside its window. Now: revoke on chain, and the very next act is refused — no window.
// Real: the Home's mandate builder (`mintMandate` over the runtime's `askReplyFor` requirement), the harness's
// `delegationMandateVerifier`, the runtime's `mandateActChecksFor`, and chain-state's reader + observation cache +
// chain-state-viem's provider (`estateAuthority`). The only stand-in is the chain client's three reads.
import { describe, it, expect } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverAddress, type Address, type Hex } from 'viem';
import { delegationMandateVerifier } from '@agenticprimitives/harness';
import { planDigest } from '@agenticprimitives/orchestration';
import { createMemoryMandateUseLedger, hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { estateAuthority } from '@ap-home/shared/authority-observations';
import { askReplyFor, harnessEnforcers, mandateActChecksFor } from '../src/harness-run.js';
import { stubChainClient } from './helpers/observed-chain.js';
import { wranglerVars } from '../../../scripts/estate-shape.mts';

const { mintMandate } = await import('../../home/src/home/ask');
const env = wranglerVars(new URL('../wrangler.toml', import.meta.url).pathname, 'faithnet') as Record<string, string>;

const KEY = privateKeyToAccount(`0x${'7d'.repeat(32)}`);
const ORG = '0x3d653cbab0c99b1513439758eb2eac2039caa6e1' as Address;
const intent = { goal: 'tell the team hello' };
const capability = { id: 'organization.note', action: 'write', resource: ORG };
const plan = { steps: [{ id: 's0', toolId: 'organization.note', args: {} }] };

async function mintedWire() {
  const reply = await askReplyFor(env as never, {
    intent, addressee: ORG, deps: { readSubjectRecord: async () => null } as never,
    result: { runRef: 'r1', plan, steps: [], receipts: [], outcome: 'authority-required', required: { stepRef: 's0', toolId: 'organization.note', capability, risk: 'medium', args: {} } } as never,
  });
  if (reply.kind !== 'authority_required') throw new Error(`expected authority_required, got ${reply.kind}`);
  const wire = await mintMandate(reply, async (h: Hex) => KEY.sign({ hash: h }));
  return { ...wire, salt: BigInt(wire.salt) } as unknown as Delegation;
}

/** The estate's chain: the org's account answers ERC-1271 for its custodian's key; `revoked` is the DelegationManager. */
function chain() {
  const revoked = new Set<string>();
  const reads = { revoked: 0, signatures: 0 };
  const client = stubChainClient({
    isRevoked: (h) => { reads.revoked++; return revoked.has(h.toLowerCase()); },
    isValidSig: async (signer, digest, signature) => { reads.signatures++; return signer.toLowerCase() === ORG && (await recoverAddress({ hash: digest, signature })).toLowerCase() === KEY.address.toLowerCase(); },
  });
  const authority = estateAuthority(env as never, { client })!;
  return { revoked, reads, authorityReads: authority.cache.act };
}

const verifierOver = (authorityReads: ReturnType<typeof chain>['authorityReads']) => delegationMandateVerifier({
  actor: env.HARNESS_AGENT_SA!.toLowerCase() as Address,
  principalFor: () => ORG,
  enforcers: harnessEnforcers(env as never),
  uses: createMemoryMandateUseLedger(),
  checks: mandateActChecksFor({ authorityReads }, env as never),
});
const request = (wire: Delegation, digest: string, runRef = 'r1') => ({
  intent, presented: { ref: `m-${runRef}`, wire }, afterApproval: false, planDigest: digest,
  step: { runRef, stepRef: 's0', index: 0, step: plan.steps[0], tool: { id: 'organization.note', capability: { id: 'organization.note', action: 'write' } }, args: {}, capability, risk: 'medium' },
}) as never;

describe('H2 — an act re-reads the chain: a revocation refuses the very next act', () => {
  it('allowed while live; revoked on chain ⇒ the next act is denied at once (no 20 s window), and both acts READ the chain', async () => {
    const c = chain();
    const wire = await mintedWire();
    const pd = await planDigest(plan as never);
    const v = verifierOver(c.authorityReads);
    const first = await v.verify(request(wire, pd, 'r1'));
    expect(first.decision, JSON.stringify(first.reasons)).toBe('allow');
    const readsAfterFirst = c.reads.revoked;
    expect(readsAfterFirst).toBeGreaterThan(0);

    c.revoked.add(hashDelegation(wire, Number(env.CHAIN_ID), env.DELEGATION_MANAGER as Address).toLowerCase());
    const second = await v.verify(request(wire, pd, 'r2'));
    expect(second.decision).toBe('deny');
    expect(JSON.stringify(second.reasons)).toMatch(/revoked/);
    expect(c.reads.revoked).toBeGreaterThan(readsAfterFirst); // re-read, not remembered
  });

  it('NEGATIVE TWIN: a chain that cannot be read is not "not revoked" — the act is refused as unconfirmed', async () => {
    const wire = await mintedWire();
    const client = stubChainClient({ isRevoked: () => { throw new Error('rpc down'); }, isValidSig: () => true });
    const v = verifierOver(estateAuthority(env as never, { client })!.cache.act);
    const d = await v.verify(request(wire, await planDigest(plan as never)));
    expect(d.decision).toBe('deny');
  });

  it('NEGATIVE TWIN: authority reads that were never wired refuse every act (fail closed, no second read path)', async () => {
    const wire = await mintedWire();
    const v = delegationMandateVerifier({
      actor: env.HARNESS_AGENT_SA!.toLowerCase() as Address, principalFor: () => ORG, enforcers: harnessEnforcers(env as never),
      uses: createMemoryMandateUseLedger(), checks: mandateActChecksFor({}, env as never),
    });
    expect((await v.verify(request(wire, await planDigest(plan as never)))).decision).toBe('deny');
  });
});
