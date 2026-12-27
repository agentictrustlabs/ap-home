// THE ISSUER AGENT'S SENDER AS A PRIVATE ENTRYPOINT OF THE RUNTIME WORKER (issuer-sender.ts says what it decides).
//
//   vault Worker   [[services]] binding = "ISSUER_SENDER"  service = "<estate>-runtime"  entrypoint = "IssuerSender"
//
// It is here, and not in the vault Worker, because this Worker already sends every operation of the estate's service
// agents: it holds the caller that may sign with their custodian key (`interactionsSignUserOp`, purpose
// `ERC4337_USER_OPERATION`), the relay key that pays gas, the fee ceiling and the town's paymaster service
// (`accountClient`). The vault Worker gains no signing caller. No route reaches this class: it has no `fetch` answer
// and the Worker's public `fetch` is another export.
//
// Settings on the runtime, beside the ones it already has (RPC_URL, CHAIN_ID, ENTRY_POINT, PAYMASTER, the key service):
//   ISSUER_SENDER       var, JSON   `IssuerSenderPins`: issuer, chainId, resolver, predicate, entryPoint, townEpoch and
//                                   the SHA-256 of the vault host's caller token. Unset: every call is refused.
//   TOWN_FINALITY       service     the town's finality Worker (`verifiedHead()`), or
//   TOWN_FINALITY_URL   var         its HTTP form (`GET <url>/v1/head`). Exactly one.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { buildExecuteCallData } from '@agenticprimitives/agent-account';
import { logCallTimes } from '@ap-home/shared/call-times';
import { finalitySource, jsonRpc, pinnedChainPort } from '@ap-home/shared/verified-chain';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { chainFor } from './chain.js';
import { receiptOfRejectedOp, SEND_TIMEOUT_MS } from './chain-settle.js';
import { accountClient, buildAuditSink, detectInnerOpFailure, interactionsSignUserOp, type Env } from './index.js';
import { createIssuerSender, issuerSenderPins, senderCaller, type IssuerSendInput, type IssuerSenderPorts, type SentOperation } from './issuer-sender.js';
import { getRelayerAccount } from './relayer.js';

/** The sender's ports from this Worker's settings. Throws `issuer_sender_not_configured` when one is missing or the
 *  pins name another chain, EntryPoint or estate issuer than this runtime's own. */
export function issuerSenderPorts(env: Env): IssuerSenderPorts {
  const pins = issuerSenderPins(env.ISSUER_SENDER);
  const rpcUrl = (env.RPC_URL ?? '').trim();
  if (!rpcUrl || String(pins.chainId) !== String(env.CHAIN_ID ?? '').trim() || pins.entryPoint !== String(env.ENTRY_POINT ?? '').toLowerCase() ||
      !env.PAYMASTER || (env.INTERACTIONS_SERVICE_SA && env.INTERACTIONS_SERVICE_SA.toLowerCase() !== pins.issuer)) throw Error('issuer_sender_not_configured');
  let chain: IssuerSenderPorts['chain'];
  try {
    chain = pinnedChainPort({ chainId: pins.chainId, epoch: pins.townEpoch, rpc: jsonRpc(rpcUrl),
      finality: finalitySource({ binding: env.TOWN_FINALITY, url: env.TOWN_FINALITY_URL }) });
  } catch { throw Error('issuer_sender_not_configured'); }
  return {
    pins, chain,
    caller: (token) => senderCaller(token, pins.callerSha256),
    sign: (userOpHash) => interactionsSignUserOp(env, userOpHash),
    note: (stage) => console.log(JSON.stringify({ issuerSender: 'issuer_sender_unavailable', stage })),
    async build(call) {
      const audit = buildAuditSink(env);
      // The runtime's one build path (test/paymaster-service.test.ts holds every op to it).
      const acct = accountClient(env);
      // The same sponsorship every server-side operation of this Worker has: the town's paymaster service when the
      // town runs one (inside `accountClient`), this estate's relayer signature when the paymaster verifies it.
      let verifyingPaymaster: { signFn: (hash: Hex) => Promise<Hex> } | undefined;
      if (env.PAYMASTER_VERIFYING_SIGNER) {
        const kms = await getRelayerAccount(env, 'direct-deploy', audit);
        verifyingPaymaster = { signFn: async (hash) => (await kms.signMessage({ message: { raw: hash } })) as Hex };
      }
      // One call, never a batch. Its gas is sized by the client from this call; one it cannot size is not built.
      const callData = buildExecuteCallData({ to: call.to, value: 0n, data: call.data });
      const { userOp, userOpHash, sender } = await acct.buildCallUserOp({ sender: pins.issuer, callData, paymaster: env.PAYMASTER as Address, verifyingPaymaster });
      if ((userOp as { callData?: string }).callData !== callData) throw Error('issuer_sender_unavailable');
      return {
        sender, nonce: BigInt((userOp as { nonce: bigint | string }).nonce), userOpHash: userOpHash as Hex,
        async submit(signature): Promise<SentOperation> {
          const relayer = await getRelayerAccount(env, 'direct-deploy', audit);
          const pub = createPublicClient({ chain: chainFor(env), transport: http(rpcUrl) });
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timedOut = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('no receipt')), SEND_TIMEOUT_MS); });
          const submitted = acct.submitCallUserOp({ ...userOp, signature }, relayer)
            .catch((e) => receiptOfRejectedOp(e, async (hash) => ({ receipt: await pub.getTransactionReceipt({ hash }) })));
          submitted.catch(() => undefined);
          try {
            const { receipt } = await Promise.race([submitted, timedOut]);
            // OUR operation, by its hash: a bundle can carry others, and this agent sends other operations too.
            const inner = detectInnerOpFailure(receipt as never, { sender: pins.issuer, userOpHash: userOpHash as Hex });
            return { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash,
              outcome: inner.matched === false ? 'absent' : inner.ok ? 'ran' : 'reverted' };
          } finally { clearTimeout(timer); }
        },
      };
    },
  };
}

export class IssuerSender extends WorkerEntrypoint<Env> {
  override async fetch(): Promise<Response> { return new Response(null, { status: 404 }); }

  /**
   * ONE zero-value call from the issuer's agent carrying exactly `nonce` (decimal), for the vault host's status
   * commitment. `token` is the host's own caller token. Answers `final` or `pending`; throws one fixed word otherwise
   * (issuer-sender.ts). No error from here carries an address, a digest, a reader's address or a key service answer.
   */
  async send(input: IssuerSendInput): Promise<'final' | 'pending'> {
    let ports: IssuerSenderPorts;
    try { ports = issuerSenderPorts(this.env); } catch { throw Error('issuer_sender_not_configured'); }
    // Each outgoing call's name and milliseconds on one log line; no address, digest or answer.
    try { return await logCallTimes('issuer-sender', 'send', () => createIssuerSender(ports).send(input)); }
    catch (e) {
      const word = e instanceof Error && /^issuer_sender_[a-z_]{3,30}$/.test(e.message) ? e.message : 'issuer_sender_unavailable';
      console.log(JSON.stringify({ issuerSender: word }));
      throw Error(word);
    }
  }
}
