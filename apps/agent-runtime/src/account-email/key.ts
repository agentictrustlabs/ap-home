// THE ISSUER ACCOUNT'S KEY AND ITS REGISTRY CALLS, for account-only Email Verified and for nothing else.
//
// The account's custodian is a key-service key whose only caller is this runtime, so what is signed with it is decided
// here. There is no "sign this digest" and no "send this call": each act takes the documents, checks them against the
// settings, and builds the digest or the call itself.
//
//   sign       for the signer Worker: S2 live and standing on chain, the resident on the list, approver key A's child
//              for exactly this credential. Signs that credential's EIP-712 digest.
//   anchor     in this Worker: `timestamp(commitment)`, the commitment recomputed from a credential this path signed and its salt.
//   status     for the operator: suspend, reinstate or revoke the handles inside a credential this path signed.
//              It works after S2 has ended, and it needs no approval: it can only take away.
import { encodeFunctionData, type Address, type Hex } from 'viem';
import { credentialStandingAbi } from '@agenticprimitives/chain-state-viem';
import { accountAnchorCommitment, accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import type { Hex32 } from '@agenticprimitives/verifiable-credentials';
import type { IssuerSenderPorts, SentOperation } from '../issuer-sender.js';
import type { StandingChain } from './approval.js';
import { checkAccountEmailRelease, checkIssuedCredential } from './order.js';
import { requireLive, requireResident, type AccountEmailSettings } from './settings.js';

const refuse = (word: string): never => { throw Error(word); };
export type AccountStatusAct = 'suspend' | 'reinstate' | 'revoke';

export interface AccountEmailKeyPorts {
  now(): number;
  /** Constant-time comparison of a token with a pinned SHA-256. */
  caller(token: string | undefined, sha256: string): Promise<boolean>;
  stands(): Promise<boolean>;
  chain: StandingChain;
  signTypedDigest(digest: Hex32): Promise<Hex>;
  /** One sponsored operation from the issuer's account (issuer-sender-worker.ts), and the account key over its hash. */
  build: IssuerSenderPorts['build'];
  signOperation: IssuerSenderPorts['sign'];
  settle?: { tries: number; waitMs: number; sleep(ms: number): Promise<void> };
}

export function createAccountEmailKey(s: AccountEmailSettings, p: AccountEmailKeyPorts) {
  const registry = s.chain.registry.address;
  const settle = p.settle ?? { tries: 40, waitMs: 250, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

  async function read(functionName: string, args: readonly unknown[]): Promise<unknown> {
    const [chainId, head] = await Promise.all([p.chain.getChainId(), p.chain.getBlock({ blockTag: 'finalized' })]);
    if (chainId !== s.chainId) refuse('account_email_wrong_chain');
    const out = await p.chain.readContract({ address: registry, abi: credentialStandingAbi, functionName, args, blockNumber: head.number });
    if ((await p.chain.getBlock({ blockNumber: head.number })).hash !== head.hash) refuse('account_email_head_moved');
    return out;
  }
  /** One registry call, sent only when its effect is not on chain yet. `pending`: handed over or unknown; ask again. */
  async function send(call: () => Promise<Hex>, done: () => Promise<boolean>): Promise<'final' | 'pending'> {
    if (await done()) return 'final';
    const data = await call();
    const built = await p.build({ to: registry, data });
    if (built.sender.toLowerCase() !== s.issuer) return refuse('account_email_unavailable');
    const signature = await p.signOperation(built.userOpHash);
    let sent: SentOperation;
    try { sent = await built.submit(signature); } catch { return 'pending'; }
    if (sent.outcome === 'reverted') refuse('account_email_reverted');
    for (let i = 0; i < settle.tries; i++) {
      if (i) await settle.sleep(settle.waitMs);
      try { if (await done()) return 'final'; } catch { /* no verified head now: ask again, then answer pending */ }
    }
    return 'pending';
  }
  const encode = (functionName: 'timestamp' | 'revokeOffchain' | 'setSuspended', args: readonly unknown[]) => encodeFunctionData({ abi: credentialStandingAbi, functionName, args } as never);

  return {
    async sign(cmd: unknown, token: string | undefined): Promise<Hex> {
      if (!await p.caller(token, s.callers.signerSha256)) refuse('account_email_refused');
      const r = await checkAccountEmailRelease(s, cmd, p.now());
      if (await p.stands() !== true) refuse('account_email_standing_not_approved');
      return p.signTypedDigest(r.signingDigest);
    },
    async anchor(credential: unknown, salt: Hex32): Promise<'final' | 'pending'> {
      const now = p.now();
      requireLive(s, now);
      const c = await checkIssuedCredential(s, credential);
      requireResident(s, c.member);
      // Later than this no verifier accepts the anchor.
      if (now < c.from - 5 || now > c.from + s.agreement.maxAnchorDelaySeconds) refuse('account_email_anchor_late');
      const commitment = accountAnchorCommitment({ agreementDigest: s.agreement.digest, issuer: s.issuerDid, salt, securedDigest: accountDigest(c.credential) });
      return send(async () => encode('timestamp', [commitment]), async () => ((await read('getInclusion', [commitment])) as readonly [bigint, bigint])[1] !== 0n);
    },
    async status(credential: unknown, act: AccountStatusAct, token: string | undefined): Promise<'final' | 'pending'> {
      if (!await p.caller(token, s.callers.statusSha256) || !['suspend', 'reinstate', 'revoke'].includes(act)) refuse('account_email_refused');
      const { credential: { credentialStatus: [revocation, suspension] } } = await checkIssuedCredential(s, credential);
      if (act === 'revoke')
        return send(async () => encode('revokeOffchain', [revocation.handle]), async () => (await read('getRevokeOffchain', [s.issuer, revocation.handle])) !== 0n);
      const want = act === 'suspend';
      const state = async () => (await read('state', [s.issuer, suspension.handle])) as readonly [bigint, boolean];
      return send(async () => encode('setSuspended', [suspension.handle, (await state())[0], want]), async () => (await state())[1] === want);
    },
  };
}
export type AccountEmailKey = ReturnType<typeof createAccountEmailKey>;
