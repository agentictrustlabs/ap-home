// W2 DEPLOY, DEFECT 1, in the RUNTIME — every chain read the runtime makes about a delegator goes through the shared
// `estateAuthority` and is keyed by the account's custody epoch, exactly like the vault's: the ACT reads (a mandate's
// grants, a Library grant re-decided in A2aTaskDO, a study grant, the harness's approvals), the PRIVATE-READ class
// (InteractionsDO's standing wires; `verifyDelegation` for an inbox poll) and REGULATED-READ (`verifyDelegation` for
// pii.*), and the shadow gateway's cold verdict. So the runtime refused the same pre-reset accounts.
//
// REAL: the runtime's own faithnet vars (apps/agent-runtime/wrangler.toml — the deployed declaration, RPC_URL aside, a
// secret), the shared `estateAuthority` / `actReadsOf` / `privateReadsOf` / `readClassReads`, chain-state +
// chain-state-viem, viem's transport, the delegation package's `verifyLiveDelegation`, `coldVerdictFor`. The ONLY
// stand-in is `fetch`, answering from the READ-ONLY faithnet capture (apps/shared/fixtures/faithnet-epochless-accounts.json).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Address, Hex } from 'viem';
import { verifyLiveDelegation, type Delegation } from '@agenticprimitives/delegation';
import { actReadsOf, estateAuthority, isConfirmedEvidence, observedDelegationChecks, observedWireChecks, privateReadsOf,
  readClassReads, type AuthorityEnv } from '@ap-home/shared/authority-observations';
import { EPOCHLESS_REFUSAL_SOURCE } from '@ap-home/shared/epochless-accounts';
import { FAITHNET_EPOCHLESS as CAP, account, replay, type ReplayControl } from '@ap-home/shared/fixtures/recorded-rpc';
import { wranglerVars } from '../../../scripts/estate-shape.mts';
import { coldVerdictFor } from '../src/gateway-mount';

const AFFECTED = account('pokersite');
const UNAFFECTED = account('alice.me');
// Faithnet's declaration, over the contracts the capture was recorded on (faithnet moved to generation 5 on 2026-12-28).
const FAITHNET = { ...wranglerVars(new URL('../wrangler.toml', import.meta.url).pathname, 'faithnet'), ...CAP.contracts };
const TEST_ONE = wranglerVars(new URL('../wrangler.toml', import.meta.url).pathname, 'test-one');
const envOf = (vars: Record<string, string>, over: Record<string, string | undefined> = {}): AuthorityEnv =>
  ({ ...vars, RPC_URL: CAP.rpc, ...over }) as AuthorityEnv;

let rpc: ReplayControl;
beforeEach(() => { vi.resetModules(); const r = replay(); rpc = r.control; vi.stubGlobal('fetch', r.fetch); });
afterEach(() => { vi.unstubAllGlobals(); });

const delegationOf = (a: typeof AFFECTED): Delegation => ({ ...a.delegation!, salt: BigInt(a.delegation!.salt) } as unknown as Delegation);
const now = () => Math.floor(Date.now() / 1000);
let clock = Date.now();
const fresh = (env: AuthorityEnv) => estateAuthority(env, { now: () => clock })!; // not memoised: no breaker state crosses tests

/** The act-class grant decision A2aTaskDO / the harness make (observed checks + verifyLiveDelegation). */
async function actDecision(env: AuthorityEnv, a: typeof AFFECTED) {
  const checks = observedDelegationChecks<Delegation>(fresh(env).cache.act, () => a.delegation!.hash);
  return verifyLiveDelegation({
    delegation: delegationOf(a),
    enforcers: { timestamp: '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293' } as never,
    now: now(),
    checks: { delegationDigest: () => a.delegation!.hash, isRevoked: checks.isRevoked, verifySignature: checks.verifySignature },
  } as never) as Promise<{ ok: boolean; reason?: string }>;
}

describe('defect 1 — the runtime\'s deployed faithnet declaration', () => {
  it('carries the stage and the pre-reset allowance (derived from the estate declaration); test-one carries no allowance', () => {
    expect(FAITHNET.ESTATE_STAGE).toBe('development');
    expect(FAITHNET.LEGACY_VAULT_KEY_BINDINGS).toBe('allow-until-rebind');
    expect(TEST_ONE.LEGACY_VAULT_KEY_BINDINGS).toBeUndefined();
    expect(fresh(envOf(FAITHNET)).epochlessAllowed).toBe(true);
    expect(fresh(envOf(TEST_ONE)).epochlessAllowed).toBe(false);
  });
});

describe('defect 1 — an affected account through each runtime reader', () => {
  it('ACT reads (mandate grants, Library grant, the harness): accepted under the faithnet declaration', async () => {
    const r = await actDecision(envOf(FAITHNET), AFFECTED);
    expect(r).toMatchObject({ ok: true });
    expect(rpc.misses).toEqual([]);
  });

  it('ACT reads: REFUSED on a production runtime, and on a runtime whose estate declares no allowance', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await actDecision(envOf(FAITHNET, { ESTATE_STAGE: 'production' }), AFFECTED)).ok).toBe(false);
      expect((await actDecision(envOf(FAITHNET, { LEGACY_VAULT_KEY_BINDINGS: undefined }), AFFECTED)).ok).toBe(false);
    } finally { spy.mockRestore(); }
  });

  it('ACT reads: REFUSED when the custodyEpoch() call fails at the transport', async () => {
    rpc.fault = 'epoch-call-503';
    expect((await actDecision(envOf(FAITHNET), AFFECTED)).ok).toBe(false);
  });

  it('ACT reads: REFUSED when revoked on chain', async () => {
    rpc.revoked.add(AFFECTED.delegation!.hash.toLowerCase());
    expect((await actDecision(envOf(FAITHNET), AFFECTED)).ok).toBe(false);
  });

  it('PRIVATE-READ (InteractionsDO standing wires): accepted, and read fresh on every use', async () => {
    const a = fresh(envOf(FAITHNET));
    const wire = observedWireChecks(readClassReads(a.cache, 'private-read'));
    const ask = () => wire.erc1271(AFFECTED.address as Address, AFFECTED.delegation!.hash, AFFECTED.delegation!.signature);
    const first = await ask();
    expect(first.answer).toBe(true);
    expect(isConfirmedEvidence(first.observation)).toBe(true);
    const reads = rpc.calls.length;
    clock += 1_000;
    expect((await ask()).answer).toBe(true);
    expect(rpc.calls.length).toBeGreaterThan(reads); // nothing served from the cache: no epoch could ever invalidate it
    expect((await wire.isRevoked(AFFECTED.delegation!.hash, AFFECTED.address as Address)).answer).toBe(false);
  });

  it('PRIVATE-READ: REFUSED on production, naming why', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const reads = readClassReads(fresh(envOf(FAITHNET, { ESTATE_STAGE: 'production' })).cache, 'private-read');
      const r = await reads.verifySignature({ signer: AFFECTED.address as Address, digest: AFFECTED.delegation!.hash, signature: AFFECTED.delegation!.signature });
      expect(r.valid).toBe(false);
      expect(r.observation.source).toBe(EPOCHLESS_REFUSAL_SOURCE);
    } finally { spy.mockRestore(); }
  });

  it('REGULATED-READ (verifyDelegation for pii.*): accepted; a wrong signature refused', async () => {
    const reads = readClassReads(fresh(envOf(FAITHNET)).cache, 'regulated-read');
    const ok = await reads.verifySignature({ signer: AFFECTED.address as Address, digest: CAP.digest, signature: AFFECTED.signatures.custodian! });
    expect(ok.valid && isConfirmedEvidence(ok.observation)).toBe(true);
    const bad = await reads.verifySignature({ signer: AFFECTED.address as Address, digest: CAP.digest, signature: AFFECTED.signatures.stranger! });
    expect(bad.valid).toBe(false);
  });

  it('the module-level entry points the runtime calls (actReadsOf / privateReadsOf) take the same declaration', async () => {
    const env = envOf(FAITHNET);
    expect((await actReadsOf(env).verifySignature({ signer: AFFECTED.address as Address, digest: CAP.digest, signature: AFFECTED.signatures.custodian! })).valid).toBe(true);
    expect((await privateReadsOf(env).verifySignature({ signer: AFFECTED.address as Address, digest: CAP.digest, signature: AFFECTED.signatures.custodian! })).valid).toBe(true);
  });

  it('the shadow gateway never mints a cached verdict for it (its epoch can never move to invalidate one); a generation-4 account still gets one', async () => {
    const a = fresh(envOf(FAITHNET));
    const binding = (x: typeof AFFECTED) => ({ delegationHash: x.delegation!.hash, chainId: CAP.chainId, manager: CAP.contracts.DELEGATION_MANAGER, deploymentEpoch: `${CAP.chainId}:x` });
    const grant = (x: typeof AFFECTED) => ({ delegator: x.address, delegate: x.delegation!.delegate, signature: x.delegation!.signature });
    const opts = { epochless: (p: string) => a.epochless.isServedEpochless(p) };
    expect(await coldVerdictFor(a.cache.act, grant(AFFECTED), binding(AFFECTED), opts)).toBeNull();
    const v = await coldVerdictFor(a.cache.act, grant(UNAFFECTED as typeof AFFECTED), binding(UNAFFECTED as typeof AFFECTED), opts);
    expect(v?.custodyEpoch).toBe('0');
  });
});

describe('defect 1 — an unaffected (generation-4) account through the runtime readers is unchanged', () => {
  for (const [name, over] of [['development', {}], ['production', { ESTATE_STAGE: 'production' }]] as const) {
    it(`accepted on a ${name} runtime`, async () => {
      expect((await actDecision(envOf(FAITHNET, over), UNAFFECTED as typeof AFFECTED)).ok).toBe(true);
    });
  }
});

export type { Hex };
