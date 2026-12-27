// THE ISSUER AGENT'S SENDER (Ring 0 spec 465 §6.2.0, §6.2.3; docs/runbooks/connect-credential-acts.md "ISSUER_SENDER").
//
// The estate issuer's host runs in the vault Worker and holds no signing key. When its clock (or the operator's
// enrolment) has a status commitment to put on chain, it asks this sender for ONE user operation from the issuer's own
// agent. The sender runs where the estate's service agents already send operations: the runtime Worker, which signs
// with the agent's custodian key in the key service (`ERC4337_USER_OPERATION`) and is sponsored by the town's gateway
// paymaster. This file is the decision, pure over its ports. issuer-sender-worker.ts binds the ports.
//
// WHAT IT WILL SEND. Exactly one call shape, derived from this Worker's own pins and never from the request:
//
//     <resolver>.setBytes32Property(<issuer>, <predicate>, <commitment>)      value 0, from <issuer>
//
// with `resolver`, `issuer` and `predicate` equal to the pins, and `commitment` any non-zero 32 bytes. That is the
// status commitment of every scheduled publication, and it is also the whole of enrolment: enrolling at sequence 1 is
// this same call with the empty head's commitment (apps/vault estate-issuer-composition.ts `enrol`). Any other target,
// selector, subject, predicate, value, sender or trailing byte is refused before anything is read or signed.
//
// WHAT IT ANSWERS
//   'final'    the commitment is on chain at a head the town's finality service verified, read by block hash;
//   'pending'  an operation was handed to the chain and is not final yet, or its outcome is not known. The caller
//              reads the chain before it asks again (createStatusSubmitter);
//   throws     a refusal, with one fixed word. Nothing was signed, except `issuer_sender_reverted`, where the operation
//              ran and its inner call failed: the nonce is spent and the commitment is not there.
//
// Finality is never the node's `finalized` tag (Besu QBFT does not serve it) and never a receipt alone. It is the
// verified head from @ap-home/shared/verified-chain, with the operation's own block at or below it and still canonical.
import { decodeFunctionData, encodeFunctionData, type Address, type Hex } from 'viem';

type Hex32 = `0x${string}`;
const addr = (v: unknown): v is Address => typeof v === 'string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(v);
const hash = (v: unknown): v is Hex32 => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const sha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/** The estate profile's two calls this sender knows: the write it sends and the read it judges by. The same ABI the
 *  vault's journal builds the call from (apps/vault/src/issuer-publication-journal.ts `statusProfileAbi`). */
export const STATUS_PROFILE_ABI = [
  { type: 'function', name: 'setBytes32Property', stateMutability: 'nonpayable', inputs: [{ name: 'subject', type: 'address' }, { name: 'predicate', type: 'bytes32' }, { name: 'value', type: 'bytes32' }], outputs: [] },
  { type: 'function', name: 'getBytes32Property', stateMutability: 'view', inputs: [{ name: 'subject', type: 'address' }, { name: 'predicate', type: 'bytes32' }], outputs: [{ type: 'bytes32' }] },
] as const;
export const ENTRY_POINT_NONCE = [{ type: 'function', name: 'getNonce', stateMutability: 'view', inputs: [{ name: 'sender', type: 'address' }, { name: 'key', type: 'uint192' }], outputs: [{ type: 'uint256' }] }] as const;

/** The runtime's pins for the sender (`ISSUER_SENDER`, JSON). Public values and one token DIGEST. */
export interface IssuerSenderPins {
  /** The issuer: the estate's Connect service agent. The only account this sender sends from. */
  issuer: Address;
  chainId: number;
  /** The town's profile resolver and the registered status predicate. */
  resolver: Address;
  predicate: Hex32;
  entryPoint: Address;
  /** The chain deployment the town's finality service must name. */
  townEpoch: string;
  /** SHA-256 (lowercase hex) of the vault host's caller token. */
  callerSha256: string;
}
const PIN_KEYS = 'callerSha256,chainId,entryPoint,issuer,predicate,resolver,townEpoch';

/** Parse and check the pins. A missing member, an extra one or a wrong shape: `issuer_sender_not_configured`. */
export function issuerSenderPins(text: string | undefined): IssuerSenderPins {
  let p: IssuerSenderPins;
  try { p = JSON.parse(text ?? '') as IssuerSenderPins; } catch { throw Error('issuer_sender_not_configured'); }
  if (!p || typeof p !== 'object' || Object.keys(p).sort().join() !== PIN_KEYS || !addr(p.issuer) || !addr(p.resolver) || !addr(p.entryPoint) ||
      !hash(p.predicate) || !Number.isSafeInteger(p.chainId) || p.chainId < 1 || typeof p.townEpoch !== 'string' || !p.townEpoch || p.townEpoch.length > 128 ||
      !sha(p.callerSha256) || new Set([p.issuer, p.resolver, p.entryPoint]).size !== 3) throw Error('issuer_sender_not_configured');
  return p;
}

/** Constant-time comparison of a bearer token's SHA-256 with a pin. */
export async function senderCaller(token: string | undefined, pinSha256: string): Promise<boolean> {
  if (typeof token !== 'string' || !/^[\w-]{43,128}$/.test(token) || !/^[0-9a-f]{64}$/.test(pinSha256)) return false;
  const seen = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= seen[i]! ^ parseInt(pinSha256.slice(i * 2, i * 2 + 2), 16);
  return diff === 0;
}

export interface IssuerSendInput { sender: string; to: string; data: string; nonce: string; token?: string }

/**
 * THE ALLOW-LIST. Returns the one call this request may become, rebuilt from the pins and the commitment, or throws
 * `issuer_sender_refused`. The request's own `to` and `data` are compared and then dropped: what is signed is the
 * call built here.
 */
export function allowedIssuerCall(pins: IssuerSenderPins, input: IssuerSendInput): { to: Address; data: Hex; commitment: Hex32; nonce: bigint } {
  const refuse = (): never => { throw Error('issuer_sender_refused'); };
  if (!input || typeof input !== 'object' || Object.keys(input).filter((k) => k !== 'token').sort().join() !== 'data,nonce,sender,to') refuse();
  const { sender, to, data, nonce } = input;
  if (sender !== pins.issuer || to !== pins.resolver || typeof data !== 'string' || !/^0x(?:[0-9a-f]{2}){100}$/.test(data) ||
      typeof nonce !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(nonce)) refuse();
  // Key 0 only: the account's sequence as the vault read it from the EntryPoint (`getNonce(issuer, 0)`).
  const pinned = BigInt(nonce);
  if (pinned >= 1n << 64n) refuse();
  let commitment: Hex32;
  try {
    const call = decodeFunctionData({ abi: STATUS_PROFILE_ABI, data: data as Hex });
    if (call.functionName !== 'setBytes32Property') return refuse();
    const [subject, predicate, value] = call.args;
    if (subject.toLowerCase() !== pins.issuer || predicate !== pins.predicate || !hash(value)) return refuse();
    commitment = value;
  } catch { return refuse(); }
  const built = encodeFunctionData({ abi: STATUS_PROFILE_ABI, functionName: 'setBytes32Property', args: [pins.issuer, pins.predicate, commitment] });
  if (built !== data) refuse();
  return { to: pins.resolver, data: built, commitment, nonce: pinned };
}

/** A chain port with verified finality (@ap-home/shared/verified-chain `pinnedChainPort`), as far as the sender uses it. */
export interface SenderChain {
  getChainId(): Promise<number>;
  getBlock(input: { blockTag: 'finalized' } | { blockNumber: bigint }): Promise<{ number: bigint; hash: Hex32 }>;
  readContract(input: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[]; blockNumber: bigint }): Promise<unknown>;
}
export interface SentOperation {
  /** The block the bundle was mined in. */
  blockNumber: bigint;
  blockHash: Hex32;
  /** What the EntryPoint said about OUR operation, by its hash: ran, reverted, or not in this receipt at all. */
  outcome: 'ran' | 'reverted' | 'absent';
}
export interface IssuerSenderPorts {
  pins: IssuerSenderPins;
  /** Constant-time comparison of the caller's token with `pins.callerSha256`. */
  caller(token: string | undefined): Promise<boolean>;
  chain: SenderChain;
  /** Build ONE operation from `pins.issuer` executing this call with value 0, sponsored by the town's paymaster. */
  build(call: { to: Address; data: Hex }): Promise<{ sender: string; nonce: bigint; userOpHash: Hex32; submit(signature: Hex): Promise<SentOperation> }>;
  /** The issuer's custodian key in the key service, over the operation hash (`ERC4337_USER_OPERATION`). */
  sign(userOpHash: Hex32): Promise<Hex>;
  /** Told which step could not be done when the answer is `issuer_sender_unavailable`: the verified head and its two
   *  reads, the operation's build (which sizes its gas, so a call the resolver would revert fails here) or the
   *  custodian's signature. A fixed word for the operator's log; the caller is told nothing more. */
  note?(stage: 'head' | 'build' | 'sign'): void;
  /** How long to wait for the verified head to reach the operation's block: tries and the pause between them. */
  settle?: { tries: number; waitMs: number; sleep(ms: number): Promise<void> };
}

export function createIssuerSender(ports: IssuerSenderPorts) {
  const { pins, chain } = ports;
  const settle = ports.settle ?? { tries: 28, waitMs: 250, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
  if (!Number.isSafeInteger(settle.tries) || settle.tries < 1 || settle.tries > 28) throw Error('issuer_sender_not_configured');

  /** The verified head, and the two values read at it by block hash: the commitment and the issuer's nonce. */
  async function atHead(known?: { number: bigint; hash: Hex32 }) {
    const [chainId, head] = await Promise.all([chain.getChainId(), known ?? chain.getBlock({ blockTag: 'finalized' })]);
    if (chainId !== pins.chainId) throw Error('wrong_chain');
    const [commitment, nonce] = await Promise.all([
      chain.readContract({ address: pins.resolver, abi: STATUS_PROFILE_ABI, functionName: 'getBytes32Property', args: [pins.issuer, pins.predicate], blockNumber: head.number }),
      chain.readContract({ address: pins.entryPoint, abi: ENTRY_POINT_NONCE, functionName: 'getNonce', args: [pins.issuer, 0n], blockNumber: head.number }),
    ]);
    // Still the canonical block at that height once both reads are back.
    if ((await chain.getBlock({ blockNumber: head.number })).hash !== head.hash || typeof nonce !== 'bigint') throw Error('head_not_canonical');
    return { head, commitment: commitment as Hex32, nonce };
  }
  const unavailable = async <T>(stage: 'head' | 'build' | 'sign', read: () => Promise<T>): Promise<T> => {
    try { return await read(); } catch { try { ports.note?.(stage); } catch { /* a log never changes the answer */ } throw Error('issuer_sender_unavailable'); }
  };

  return {
    async send(input: IssuerSendInput): Promise<'final' | 'pending'> {
      // 1. Who asks, and for what. Both before any read: a refused request costs nothing and learns nothing.
      if (!await ports.caller(input?.token).catch(() => false)) throw Error('issuer_sender_refused');
      const call = allowedIssuerCall(pins, input);

      // 2. The chain at a verified head. With no verified head nothing is signed: the nonce below could be stale.
      //    The operation is built beside that reading (it is only sized and sponsored, by reads): what the reading says
      //    is judged first, as before, and nothing of the issuer's is signed until both are back and agree.
      const building = unavailable('build', () => ports.build({ to: call.to, data: call.data }));
      building.catch(() => undefined);
      const before = await unavailable('head', () => atHead());
      if (before.commitment === call.commitment) return 'final';
      // The account has moved past the recorded nonce (or the record is ahead of the chain): this attempt is over.
      if (before.nonce !== call.nonce) throw Error('issuer_sender_nonce_moved');

      // 3. One operation carrying exactly that nonce. A builder that read a newer nonce is the same refusal.
      const built = await building;
      if (built.sender.toLowerCase() !== pins.issuer || !hash(built.userOpHash)) throw Error('issuer_sender_unavailable');
      if (built.nonce !== call.nonce) throw Error('issuer_sender_nonce_moved');
      const signature = await unavailable('sign', () => ports.sign(built.userOpHash));

      // 4. Sent once. From here the outcome may be unknown, and unknown is `pending`: never assumed unsent.
      let sent: SentOperation;
      try { sent = await built.submit(signature); } catch { return 'pending'; }
      if (sent.outcome === 'reverted') throw Error('issuer_sender_reverted');
      if (sent.outcome !== 'ran' || !hash(sent.blockHash) || typeof sent.blockNumber !== 'bigint') return 'pending';

      // 5. Final only at a verified head at or past the operation's block, with that block still canonical and the
      //    commitment read there by hash.
      for (let i = 0; i < settle.tries; i++) {
        if (i) await settle.sleep(settle.waitMs);
        try {
          // Only the head is asked until it has reached the operation's block: a block a second, and the reads at the
          // head are worth nothing before that.
          const head = await chain.getBlock({ blockTag: 'finalized' });
          if (head.number < sent.blockNumber) continue;
          const [now, mined] = await Promise.all([atHead(head), chain.getBlock({ blockNumber: sent.blockNumber })]);
          if (mined.hash !== sent.blockHash) return 'pending';
          return now.commitment === call.commitment ? 'final' : 'pending';
        } catch { /* no verified head now: ask again, then answer pending */ }
      }
      return 'pending';
    },
  };
}
export type IssuerSender = ReturnType<typeof createIssuerSender>;
