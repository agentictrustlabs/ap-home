// W2 DEPLOY, DEFECT 1 — the new vault refused real accounts ("signature check unavailable") because their AgentAccount
// implementation (faithchain generation 1, `0x8691bFE5…aE9a7`) has no `custodyEpoch()`.
//
// REAL: the vault's `vaultChainReaders` (what `baseConfig` hands the MCP verifier), the shared `estateAuthority`, chain-state's
// reader + observation cache, chain-state-viem's provider, viem's HTTP transport and its error classification, and the
// delegation package's `verifyDelegationToken`. The ONLY stand-in is `fetch`, answering from the READ-ONLY capture of
// faithnet (apps/shared/fixtures/faithnet-epochless-accounts.json, scripts/capture-epochless-accounts.mts): the node's own
// revert object for `custodyEpoch()`, real `isValidSig` answers for real custodian signatures, real `isRevoked` answers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { keccak256, toHex } from 'viem';
import { mintDelegationToken, verifyDelegationToken, type Delegation, type JtiStore } from '@agenticprimitives/delegation';
import { estateAuthority } from '@ap-home/shared/authority-observations';
import { EPOCHLESS_REFUSAL_SOURCE } from '@ap-home/shared/epochless-accounts';
import { FAITHNET_EPOCHLESS as CAP, account, replay, type ReplayControl } from '@ap-home/shared/fixtures/recorded-rpc';
import { vaultChainReaders } from '../src/index';

const AFFECTED = account('pokersite');
const AFFECTED_2 = account('demo-admin');
const UNAFFECTED = account('alice.me');
const USV_SELECTOR = '0x98ef1ed8'; // isValidSig(address,bytes32,bytes) — counted to prove a verdict was re-read

const DEV = { ESTATE_STAGE: 'development', LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind' };
const PROD = { ESTATE_STAGE: 'production', LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind' }; // a hand-set var on production does nothing
const DEV_UNDECLARED = { ESTATE_STAGE: 'development' };
const baseEnv = {
  CHAIN_ID: String(CAP.chainId), RPC_URL: CAP.rpc, ESTATE_ID: 'faithnet',
  DELEGATION_MANAGER: CAP.contracts.DELEGATION_MANAGER, UNIVERSAL_SIGNATURE_VALIDATOR: CAP.contracts.UNIVERSAL_SIGNATURE_VALIDATOR,
};

let rpc: ReplayControl;
let clock: number;
beforeEach(() => {
  const r = replay();
  rpc = r.control;
  vi.stubGlobal('fetch', r.fetch);
  clock = Date.now();
});
afterEach(() => { vi.unstubAllGlobals(); });

/** A fresh vault reader set per test (`now` injected ⇒ not memoised: no breaker state crosses tests). */
const vaultFor = (settings: Record<string, string>) => {
  const authority = estateAuthority({ ...baseEnv, ...settings }, { now: () => clock })!;
  return { authority, readers: vaultChainReaders(authority) };
};
const sig = (readers: ReturnType<typeof vaultFor>['readers'], a: typeof AFFECTED, which: 'custodian' | 'stranger' = 'custodian') =>
  readers.chainSignatureReader.verifySmartAgentSignature({ signer: a.address as Address, digest: CAP.digest, signature: a.signatures[which]! });
const source = (r: { evidence?: unknown }) => (r.evidence as { source: string }).source;
const sigReads = () => rpc.calls.filter((c) => c.endsWith(`|${USV_SELECTOR}`)).length;

/** The vault's verify of a REAL delegation token: the recorded delegation, a token minted by its fixture session key. */
async function verifyToken(settings: Record<string, string>, a: typeof AFFECTED) {
  const d = a.delegation!;
  const delegation: Delegation = { ...d, salt: BigInt(d.salt) } as unknown as Delegation;
  const sessionKey = privateKeyToAccount(keccak256(toHex(`ap-home fixture session key ${a.address}`)));
  const { token } = await mintDelegationToken(
    { iss: 't', aud: 'urn:mcp:server:person', sub: d.delegator, delegation, sessionKeyAddress: sessionKey.address, ttlSeconds: 300, usageLimit: 10 } as never,
    (message: string) => sessionKey.signMessage({ message }),
  );
  const used = new Map<string, number>();
  const jtiStore: JtiStore = { async trackUsage(jti, limit) { const n = (used.get(jti) ?? 0) + 1; used.set(jti, n); return { usage: n, allowed: n <= limit }; } };
  const { readers } = vaultFor(settings);
  return verifyDelegationToken(token, {
    audience: 'urn:mcp:server:person', chainId: CAP.chainId, rpcUrl: CAP.rpc,
    delegationManager: CAP.contracts.DELEGATION_MANAGER as Address,
    enforcerMap: { delegationManager: CAP.contracts.DELEGATION_MANAGER as Address, timestamp: '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293' } as never,
    enforceOnChain: true, jtiStore, allowUnboundSessionToken: true, ...readers,
  } as never) as Promise<{ error?: string; principal?: string }>;
}

describe('defect 1 — the recorded chain facts the rule rests on', () => {
  it('the affected accounts proxy to the generation-1 implementation and revert custodyEpoch() with empty data; the unaffected one answers 0', () => {
    for (const a of [AFFECTED, AFFECTED_2, account('demo-publisher')]) {
      expect(a.erc1967Implementation).toBe('0x8691bfe5cd0bf532050e27d4ff0cd1f82d1ae9a7');
      expect(a.custodyEpochResponse).toEqual({ error: { code: 3, message: 'Execution reverted', data: '0x' } });
    }
    expect(UNAFFECTED.erc1967Implementation).toBe('0x9773d1703125956c49bf125633017bd5b4178bae');
    expect(UNAFFECTED.custodyEpochResponse).toEqual({ result: `0x${'0'.repeat(64)}` });
  });
});

describe('defect 1 — an affected account (generation-1 implementation, no custody epoch)', () => {
  it('BEFORE the fix the refusal was "could not read"; NOW, on a development estate that declares the allowance, its custodian signature verifies', async () => {
    const { readers, authority } = vaultFor(DEV);
    const r = await sig(readers, AFFECTED);
    expect(r).toMatchObject({ valid: true, deployed: true });
    expect(source(r)).toBe('faithnet-rpc');
    expect((r.evidence as { blockNumber: bigint }).blockNumber).toBe(BigInt(CAP.block));
    expect(authority.epochless.isServedEpochless(AFFECTED.address)).toBe(true);
    expect(rpc.misses).toEqual([]);
  });

  it('the real token verify accepts its real delegation on the development estate', async () => {
    const out = await verifyToken(DEV, AFFECTED);
    expect(out.error).toBeUndefined();
    expect(String(out.principal).toLowerCase()).toBe(AFFECTED.address);
  });

  it('with no epoch to invalidate a held verdict, every use re-reads the signature on chain (no verdict is served from the cache)', async () => {
    const { readers } = vaultFor(DEV);
    await sig(readers, AFFECTED);
    const first = sigReads();
    clock += 1_000; // well inside the private-read 5-minute verdict and 12-second epoch bounds
    expect((await sig(readers, AFFECTED)).valid).toBe(true);
    expect(sigReads()).toBe(first + 1);
  });

  it('REFUSED on a production-declared estate — loudly, naming the account and what the owner must do', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
    try {
      const { readers, authority } = vaultFor(PROD);
      const r = await sig(readers, AFFECTED_2);
      expect(r.valid).toBe(false);
      expect(source(r)).toBe(EPOCHLESS_REFUSAL_SOURCE);
      expect(authority.epochless.isRefusedEpochless(AFFECTED_2.address)).toBe(true);
      expect(lines.join('\n')).toMatch(new RegExp(`${AFFECTED_2.address}.*no custodyEpoch\\(\\).*must move the account`, 'i'));
      const out = await verifyToken(PROD, AFFECTED);
      expect(out.error).toBe('signature check unavailable; refusing to verify');
    } finally { spy.mockRestore(); }
  });

  it('REFUSED on a development estate that does not declare the allowance', async () => {
    const r = await sig(vaultFor(DEV_UNDECLARED).readers, AFFECTED);
    expect(r.valid).toBe(false);
    expect(source(r)).toBe(EPOCHLESS_REFUSAL_SOURCE);
  });

  for (const fault of ['epoch-call-503', 'epoch-call-rate-limited', 'malformed', 'http-503'] as const) {
    it(`REFUSED when the RPC fails (${fault}) — an unread epoch is never "no epoch", even with the allowance`, async () => {
      rpc.fault = fault;
      const { readers, authority } = vaultFor(DEV);
      const r = await sig(readers, AFFECTED);
      expect(r.valid).toBe(false);
      expect(source(r)).toMatch(/^fail-closed:/);
      expect(source(r)).not.toBe(EPOCHLESS_REFUSAL_SOURCE);
      expect(authority.epochless.isServedEpochless(AFFECTED.address)).toBe(false);
      expect((await verifyToken(DEV, AFFECTED)).error).toMatch(/check unavailable; refusing to verify/);
    });
  }

  it('REFUSED when the RPC hangs (the reader\'s own timeout ends it)', async () => {
    rpc.fault = 'hang';
    const { readers, authority } = vaultFor(DEV);
    const r = await sig(readers, AFFECTED);
    expect(r.valid).toBe(false);
    expect(authority.epochless.isServedEpochless(AFFECTED.address)).toBe(false);
  }, 15_000);

  it('REFUSED when its signature is wrong (a key that custodies nothing): the chain says invalid', async () => {
    const r = await sig(vaultFor(DEV).readers, AFFECTED, 'stranger');
    expect(r.valid).toBe(false);
    expect(source(r)).toBe('faithnet-rpc');
  });

  it('REFUSED when its authorization is revoked on chain', async () => {
    rpc.revoked.add(AFFECTED.delegation!.hash.toLowerCase());
    expect((await verifyToken(DEV, AFFECTED)).error).toBe('delegation revoked');
  });
});

describe('defect 1 — an unaffected account (generation 4) is unchanged', () => {
  for (const [name, settings] of [['development', DEV], ['production', PROD]] as const) {
    it(`verifies on a ${name} estate, keyed by its real epoch, and the verdict is held within the private-read policy`, async () => {
      const { readers, authority } = vaultFor(settings);
      const r = await sig(readers, UNAFFECTED as typeof AFFECTED);
      expect(r).toMatchObject({ valid: true, deployed: true });
      expect((r.evidence as { custodyEpoch: bigint }).custodyEpoch).toBe(0n);
      expect(authority.epochless.isServedEpochless(UNAFFECTED.address)).toBe(false);
      const first = sigReads();
      clock += 1_000;
      expect((await sig(readers, UNAFFECTED as typeof AFFECTED)).valid).toBe(true);
      expect(sigReads()).toBe(first); // served (derived) — the behaviour before the fix
      expect((await verifyToken(settings, UNAFFECTED as typeof AFFECTED)).error).toBeUndefined();
    });
  }

  it('its wrong signature is still refused', async () => {
    expect((await sig(vaultFor(DEV).readers, UNAFFECTED as typeof AFFECTED, 'stranger')).valid).toBe(false);
  });
});

export type { Hex };
