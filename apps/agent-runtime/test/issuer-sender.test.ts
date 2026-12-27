// THE ISSUER AGENT'S SENDER over fakes: a chain with a finality service, a builder, a key and a bundler. Nothing here
// calls a network or a key service.
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, encodeFunctionResult, decodeFunctionData, type Hex } from 'viem';
import { pinnedChainPort, type Checkpoint } from '@ap-home/shared/verified-chain';
import { allowedIssuerCall, createIssuerSender, ENTRY_POINT_NONCE, issuerSenderPins, senderCaller, STATUS_PROFILE_ABI, type IssuerSenderPins, type SentOperation } from '../src/issuer-sender.js';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const token = 't'.repeat(43);
const sha256 = async (s: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))).toString('hex');
const issuer = hex('1'), resolver = hex('2'), entryPoint = hex('e'), predicate = hex('5', 64), commitment = hex('c', 64);
const data = (subject = issuer, pred = predicate, value = commitment) =>
  encodeFunctionData({ abi: STATUS_PROFILE_ABI, functionName: 'setBytes32Property', args: [subject, pred, value] });

async function world() {
  const pins: IssuerSenderPins = { issuer, chainId: 41, resolver, predicate, entryPoint, townEpoch: 'ep_town', callerSha256: await sha256(token) };
  // A chain of blocks; each holds the resolver's value and the issuer's nonce as of that block.
  const s = { blocks: [{ value: hex('0', 64), nonce: 7n }], verified: 0, down: false, reorg: false,
    built: [] as { to: string; data: string }[], signed: [] as string[], submitted: 0,
    builderNonce: null as bigint | null, outcome: 'ran' as SentOperation['outcome'], submitThrows: false, mineBeyondHead: false,
    buildThrows: false, signThrows: false, noted: [] as string[] };
  const blockHash = (n: number) => hex((n + 1).toString(16).padStart(2, '0'), 32);
  const mine = (change: Partial<{ value: `0x${string}`; nonce: bigint }> = {}) => { s.blocks.push({ ...s.blocks.at(-1)!, ...change }); return s.blocks.length - 1; };
  const finality = { verifiedHead: async (): Promise<Checkpoint | null> => s.down ? null :
    { height: s.verified + 1, hash: blockHash(s.verified), stateRoot: hex('a', 64), timestamp: 1_800_000_000 + s.verified, epoch: 'ep_town' } };
  const rpc = async (method: string, params: readonly unknown[]) => {
    if (method === 'eth_chainId') return '0x29';
    if (method === 'eth_getBlockByNumber') {
      const n = Number(BigInt(params[0] as string)) - 1;
      return { number: '0x' + (n + 1).toString(16), hash: s.reorg ? hex('f', 64) : blockHash(n), stateRoot: hex('a', 64), timestamp: '0x' + (1_800_000_000 + n).toString(16) };
    }
    if (method === 'eth_call') {
      const [call, at] = params as [{ to: string; data: Hex }, { blockHash: string; requireCanonical: boolean }];
      expect(at.requireCanonical).toBe(true);
      const block = s.blocks[s.blocks.findIndex((_, i) => blockHash(i) === at.blockHash)]!;
      if (call.to === resolver) return encodeFunctionResult({ abi: STATUS_PROFILE_ABI, functionName: 'getBytes32Property', result: block.value });
      return encodeFunctionResult({ abi: ENTRY_POINT_NONCE, functionName: 'getNonce', result: block.nonce });
    }
    throw Error('unexpected ' + method);
  };
  const sender = createIssuerSender({
    pins, chain: pinnedChainPort({ chainId: 41, epoch: 'ep_town', rpc, finality }),
    caller: (t) => senderCaller(t, pins.callerSha256),
    sign: async (h) => { if (s.signThrows) throw Error('key service https://kms.example/?k=secret'); s.signed.push(h); return hex('9', 130) as Hex; },
    note: (stage) => { s.noted.push(stage); },
    build: async (call) => {
      if (s.buildThrows) throw Error('execution reverted at https://rpc.example/?k=secret');
      s.built.push(call);
      return { sender: issuer, nonce: s.builderNonce ?? s.blocks.at(-1)!.nonce, userOpHash: hex('b', 64), async submit() {
        s.submitted++;
        if (s.submitThrows) throw Error('nonce too low');
        const value = decodeFunctionData({ abi: STATUS_PROFILE_ABI, data: call.data }).args[2] as `0x${string}`;
        const n = mine(s.outcome === 'ran' ? { value, nonce: s.blocks.at(-1)!.nonce + 1n } : s.outcome === 'reverted' ? { nonce: s.blocks.at(-1)!.nonce + 1n } : {});
        if (!s.mineBeyondHead) s.verified = n;
        return { blockNumber: BigInt(n + 1), blockHash: blockHash(n), outcome: s.outcome };
      } };
    },
    settle: { tries: 2, waitMs: 1, sleep: async () => {} },
  });
  const ask = (change: Record<string, unknown> = {}) => sender.send({ sender: issuer, to: resolver, data: data(), nonce: '7', token, ...change } as never);
  return { s, pins, sender, ask, mine };
}

describe('the issuer agent’s sender', () => {
  it('sends the status commitment once, signed by the issuer’s key, and says final only at a verified head', async () => {
    const w = await world();
    expect(await w.ask()).toBe('final');
    expect(w.s.built).toEqual([{ to: resolver, data: data() }]);
    expect(w.s.signed).toEqual([hex('b', 64)]);
    expect(w.s.submitted).toBe(1);
    // Asked again for the same commitment: it is on chain at the verified head, and nothing more is built or signed.
    expect(await w.ask({ nonce: '8' })).toBe('final');
    expect(w.s.submitted).toBe(1);
    expect(w.s.signed).toHaveLength(1);
  });

  it('answers pending while the finality service has not verified the operation’s block, and never reads past it', async () => {
    const w = await world();
    w.s.mineBeyondHead = true;
    expect(await w.ask()).toBe('pending');
    expect(w.s.submitted).toBe(1);
    // The block is verified later: the same question is now final with no second operation.
    w.s.verified = w.s.blocks.length - 1;
    expect(await w.ask({ nonce: '8' })).toBe('final');
    expect(w.s.submitted).toBe(1);
  });

  it('answers pending when the send’s outcome is unknown, and when the receipt does not carry this operation', async () => {
    const thrown = await world();
    thrown.s.submitThrows = true;
    expect(await thrown.ask()).toBe('pending');
    const absent = await world();
    absent.s.outcome = 'absent';
    expect(await absent.ask()).toBe('pending');
  });

  it('refuses every call but the pinned one: another target, selector, subject, predicate, sender, value or extra bytes', async () => {
    const w = await world();
    const other = encodeFunctionData({ abi: [{ type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'v', type: 'uint256' }], outputs: [] }] as const, functionName: 'transfer', args: [hex('7'), 1n] });
    const read = encodeFunctionData({ abi: STATUS_PROFILE_ABI, functionName: 'getBytes32Property', args: [issuer, predicate] });
    const bad: Record<string, unknown>[] = [
      { to: entryPoint }, { to: hex('7') }, { sender: hex('7') }, { sender: issuer.toUpperCase() },
      { data: other }, { data: read }, { data: data(hex('7')) }, { data: data(issuer, hex('6', 64)) }, { data: data(issuer, predicate, hex('0', 64)) },
      { data: data() + '00' }, { data: data().slice(0, -2) }, { data: data().toUpperCase() }, { data: '0x' },
      { nonce: '07' }, { nonce: '-1' }, { nonce: 7 }, { nonce: (1n << 64n).toString() }, { value: '1' }, { token: 'x'.repeat(43) }, { token: undefined },
    ];
    for (const change of bad) await expect(w.ask(change), JSON.stringify(change)).rejects.toThrow('issuer_sender_refused');
    expect(w.s.built).toEqual([]);
    expect(w.s.signed).toEqual([]);
    // The allow-list itself, without the caller: what is signed is rebuilt from the pins.
    expect(allowedIssuerCall(w.pins, { sender: issuer, to: resolver, data: data(), nonce: '7' })).toEqual({ to: resolver, data: data(), commitment, nonce: 7n });
    expect(() => allowedIssuerCall(w.pins, { sender: issuer, to: resolver, data: data(), nonce: '7', extra: 1 } as never)).toThrow('issuer_sender_refused');
  });

  it('signs only an operation carrying the recorded nonce', async () => {
    const moved = await world();
    await expect(moved.ask({ nonce: '6' })).rejects.toThrow('issuer_sender_nonce_moved');
    await expect(moved.ask({ nonce: '8' })).rejects.toThrow('issuer_sender_nonce_moved');
    // The operation is built beside the head's reading. A moved nonce is judged before anything is signed or sent.
    expect(moved.s.signed).toEqual([]);
    expect(moved.s.submitted).toBe(0);
    // The builder read a newer nonce than the verified head shows (another operation of this agent landed since).
    const raced = await world();
    raced.s.builderNonce = 8n;
    await expect(raced.ask()).rejects.toThrow('issuer_sender_nonce_moved');
    expect(raced.s.signed).toEqual([]);
    expect(raced.s.submitted).toBe(0);
  });

  it('signs nothing without a verified head, and says so when the inner call reverted', async () => {
    const down = await world();
    down.s.down = true;
    await expect(down.ask()).rejects.toThrow('issuer_sender_unavailable');
    const reorg = await world();
    reorg.s.reorg = true;
    await expect(reorg.ask()).rejects.toThrow('issuer_sender_unavailable');
    expect(down.s.signed.concat(reorg.s.signed)).toEqual([]);
    const reverted = await world();
    reverted.s.outcome = 'reverted';
    await expect(reverted.ask()).rejects.toThrow('issuer_sender_reverted');
  });

  it('names the step that could not be done to the operator’s log only, and the caller still gets the one fixed word', async () => {
    const down = await world();
    down.s.down = true;
    await expect(down.ask()).rejects.toThrow(/^issuer_sender_unavailable$/);
    // A call the resolver would revert (a predicate the town has not registered) cannot be sized: it fails at the build.
    const reverting = await world();
    reverting.s.buildThrows = true;
    await expect(reverting.ask()).rejects.toThrow(/^issuer_sender_unavailable$/);
    const unsigned = await world();
    unsigned.s.signThrows = true;
    await expect(unsigned.ask()).rejects.toThrow(/^issuer_sender_unavailable$/);
    expect([down.s.noted, reverting.s.noted, unsigned.s.noted]).toEqual([['head'], ['build'], ['sign']]);
    expect(unsigned.s.submitted + reverting.s.submitted).toBe(0);
    // Nothing is noted for a call that went through.
    const fine = await world();
    await fine.ask();
    expect(fine.s.noted).toEqual([]);
  });

  it('parses its pins strictly', async () => {
    const { pins } = await world();
    expect(issuerSenderPins(JSON.stringify(pins))).toEqual(pins);
    for (const bad of [{ issuer: issuer.toUpperCase() }, { resolver: issuer }, { predicate: hex('0', 64) }, { chainId: 0 }, { townEpoch: '' }, { callerSha256: 'x' }, { extra: 1 }])
      expect(() => issuerSenderPins(JSON.stringify({ ...pins, ...bad }))).toThrow('issuer_sender_not_configured');
    expect(() => issuerSenderPins(undefined)).toThrow('issuer_sender_not_configured');
  });
});
