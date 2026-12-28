// A PERSON'S ACCOUNT-ONLY EMAIL VERIFIED, from their own Home: `POST /session/estate-account-email` (index.ts holds the
// session, custody and origin checks, the same ones the web-issued credentials have).
//
//   status    what the person's vault holds, checked now against the chain
//   export    the credential with what a stranger needs to check it, only while it is valid now; otherwise the view
//   connect   the same as status; and with a mailbox receipt, ask the issuer for one: open → approve and sign → anchor → verify → keep
//
// It is kept in the person's vault as its own record, beside the web-issued Email Verified, which this never reads or
// writes. A credential is kept only when every check of a stranger's verifier passes here first.
import { pinnedIssuerTrust, verifyAccountCredential, type AccountCredentialDecision, type AccountExchangePorts } from '@agenticprimitives/verifiable-credentials/account';
import { attachAccountProof, formatDidPkhEip155 } from '@agenticprimitives/verifiable-credentials/account';
import { createAccountSignatureReader, createCredentialStandingReader } from '@agenticprimitives/chain-state-viem';
import type { Hex32 } from '@agenticprimitives/verifiable-credentials';
import { ACCOUNT_EMAIL_HOLDER_RECORD, ACCOUNT_EMAIL_RECORD_TYPE, type AccountEmailFile, type AccountEmailRecord, type AccountEmailView } from '@ap-home/shared/account-email';
import { decodeFunctionResult, encodeFunctionData, type Hex } from 'viem';
import type { AccountEmailCredential, AccountEmailOrder } from './order.js';
import { ACCOUNT_EMAIL_TYPE } from './profile.js';
import type { AccountEmailSettings } from './settings.js';

export { ACCOUNT_EMAIL_HOLDER_RECORD };
type Issuance = { operation: Hex32; member: string; body: AccountEmailOrder['body']; salt: Hex32; credential?: AccountEmailCredential; anchored?: true; revoked?: true };
export type AccountEmailStoreStep = (step: 'open' | 'signed' | 'anchored' | 'revoked' | 'current', body: object) => Promise<Issuance | null>;

/** A chain client for a verifier over one node: `finalized` is the finality service's verified head, every read is pinned
 *  to a block HASH, and past blocks may be read (the issuer's custody when the credential was anchored). */
export function verifierClient(port: { getChainId(): Promise<number>; getBlock(i: { blockTag: 'finalized' } | { blockNumber: bigint }): Promise<{ number: bigint; hash: string; timestamp: bigint }> },
  rpc: (method: string, params: readonly unknown[]) => Promise<unknown>) {
  // One question per block number, for the life of this client (one request). A read stays pinned to the hash it was given:
  // were that block ever replaced, `requireCanonical` refuses the read. The finalized head is asked for each time.
  const blocks = new Map<bigint, ReturnType<typeof port.getBlock>>();
  const numbered = (blockNumber: bigint) => {
    let block = blocks.get(blockNumber);
    if (!block) {
      block = port.getBlock({ blockNumber });
      blocks.set(blockNumber, block);
      block.catch(() => blocks.delete(blockNumber));
    }
    return block;
  };
  const at = async (blockNumber: bigint) => ({ blockHash: (await numbered(blockNumber)).hash, requireCanonical: true });
  const none = (v: Hex): Hex | undefined => (v === '0x' ? undefined : v);
  return {
    getChainId: () => port.getChainId(),
    getBlock: (i: { blockTag: 'finalized' } | { blockNumber: bigint }) => 'blockNumber' in i ? numbered(i.blockNumber) : port.getBlock(i),
    getCode: async (i: { address: string; blockNumber: bigint }) => none(await rpc('eth_getCode', [i.address, await at(i.blockNumber)]) as Hex),
    getStorageAt: async (i: { address: string; slot: Hex; blockNumber: bigint }) => await rpc('eth_getStorageAt', [i.address, i.slot, await at(i.blockNumber)]) as Hex,
    async readContract(i: { address: string; abi: never; functionName: never; args?: never; blockNumber: bigint }) {
      const data = encodeFunctionData(i as never);
      return decodeFunctionResult({ ...(i as object), data: await rpc('eth_call', [{ to: i.address, data }, await at(i.blockNumber)]) as Hex } as never);
    },
  };
}

/** Every check a stranger makes, with this estate's own issuer trusted for this one type. */
export function accountEmailVerifier(s: AccountEmailSettings, client: unknown, now: () => number) {
  const chain = { client: client as never, chainId: s.chainId, genesisHash: s.chain.genesisHash, head: 'finalized' as const };
  const ports: Partial<AccountExchangePorts> = {
    now, accounts: createAccountSignatureReader({ ...chain, approvedAccounts: s.chain.approvedAccounts }),
    ...createCredentialStandingReader({ ...chain, registry: s.chain.registry, maxHeadAgeSeconds: s.agreement.maxHeadAgeSeconds, now }),
    issuerTrust: pinnedIssuerTrust([{ issuer: s.issuerDid, credentialType: ACCOUNT_EMAIL_TYPE, definitionDigest: s.definitionDigest, policyDigest: s.policyDigest, validFrom: 1 }]),
  };
  return (credential: AccountEmailCredential, anchorSalt: Hex32, member: string): Promise<AccountCredentialDecision> => verifyAccountCredential({
    credential, issuer: s.issuerDid, subject: formatDidPkhEip155({ chainId: s.chainId, address: member as `0x${string}` }), definitionDigest: s.definitionDigest, anchorSalt, agreement: s.agreement, ports });
}

export interface AccountEmailHomePorts {
  now(): number;
  store: AccountEmailStoreStep;
  /** The authority Worker: approval, the key's signature. */
  issue(order: AccountEmailOrder): Promise<Hex>;
  anchor(credential: AccountEmailCredential, salt: Hex32): Promise<'final' | 'pending'>;
  verify: ReturnType<typeof accountEmailVerifier>;
  read(): Promise<AccountEmailRecord | null>;
  write(record: AccountEmailRecord): Promise<void>;
}

function viewOf(record: AccountEmailRecord, d: AccountCredentialDecision, now: number): AccountEmailView {
  const c = record.credential as AccountEmailCredential;
  const standing = d.result === 'valid' ? 'valid' as const : d.checks.revocation.outcome === 'failed' ? 'revoked' as const : d.checks.suspension.outcome === 'failed' ? 'suspended' as const
    : now >= Date.parse(c.validUntil) / 1000 ? 'expired' as const : 'unknown' as const;
  return { held: true, standing, issuer: c.issuer, validFrom: c.validFrom, validUntil: c.validUntil };
}

export async function accountEmailCeremony(s: AccountEmailSettings, member: string, command: { action: 'status' | 'connect' | 'export'; receipt?: string }, p: AccountEmailHomePorts): Promise<AccountEmailView | { file: AccountEmailFile }> {
  const subject = formatDidPkhEip155({ chainId: s.chainId, address: member as `0x${string}` });
  const kept = await p.read();
  if (kept && (kept.type !== ACCOUNT_EMAIL_RECORD_TYPE || kept.subject !== subject)) throw Error('account_email_record_invalid');
  let view: AccountEmailView = { held: false };
  if (kept) {
    view = viewOf(kept, await p.verify(kept.credential as AccountEmailCredential, kept.anchorSalt as Hex32, member), p.now());
    if (command.action === 'export' && view.standing === 'valid') return { file: { credential: kept.credential, anchorSalt: kept.anchorSalt, agreement: kept.agreement } };
    // Suspended is a pause and unknown is an unread chain: neither is a reason for a second credential.
    if (command.action !== 'connect' || !['revoked', 'expired'].includes(view.standing!)) return view;
  }
  if (command.action !== 'connect') return view;
  // One signed earlier and not kept yet needs no new code. Otherwise a code is what opens an issuance.
  const now = p.now();
  let it = await p.store('current', { member });
  const usable = it?.credential && !it.revoked && now < Date.parse(it.body.validUntil) / 1000 && (it.anchored || now <= Date.parse(it.body.validFrom) / 1000 + s.agreement.maxAnchorDelaySeconds);
  if (!usable) {
    if (!command.receipt) return { ...view, codeNeeded: true };
    it = await p.store('open', { member, receipt: command.receipt });
  }
  if (!it) throw Error('account_email_record_missing');
  if (!it.credential) {
    if (!command.receipt) return { ...view, codeNeeded: true };
    const signature = await p.issue({ type: 'AccountEmailOrderV1', operation: it.operation, body: it.body, receipt: command.receipt });
    it = await p.store('signed', { operation: it.operation, credential: attachAccountProof('ApCredentialV1', it.body, { signer: s.issuerDid, agreementDigest: s.agreement.digest }, s.custodyEpoch, signature) });
  }
  if (!it?.credential) throw Error('account_email_not_signed');
  const credential = it.credential, salt = it.salt;
  // The issuer's note that it is anchored, and the check of what was anchored, are about the same final fact and do not
  // wait for each other. Both must end well before anything is kept.
  let noted: Promise<unknown> = Promise.resolve();
  if (!it.anchored) {
    if (await p.anchor(credential, salt) !== 'final') return { ...view, pending: true };
    noted = p.store('anchored', { operation: it.operation });
  }
  const record: AccountEmailRecord = { type: ACCOUNT_EMAIL_RECORD_TYPE, subject, revision: (kept?.revision ?? 0) + 1, credential, anchorSalt: salt, agreement: s.agreementDocument };
  const [decision] = await Promise.all([p.verify(credential, salt, member), noted]);
  if (decision.result === 'indeterminate') return { ...view, pending: true };
  if (decision.checks.revocation.outcome === 'failed') {
    // Revoked on chain and not noted in the issuer's record: note it, so that a new code can open a new one.
    await p.store('revoked', { operation: it.operation });
    return { ...view, codeNeeded: true };
  }
  if (decision.result !== 'valid') throw Error('account_email_not_valid');
  await p.write(record);
  return viewOf(record, decision, p.now());
}
