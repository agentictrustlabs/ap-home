// THE KEY'S PORTS IN THE RUNTIME WORKER, and its private entrypoint (key.ts says what it will sign and send).
//
//   signer Worker   [[services]] binding = "ACCOUNT_EMAIL_KEY"  service = "<estate>-runtime"  entrypoint = "AccountEmailKeyHolder"
//
// The entrypoint has ONE method, `sign`, for the signer Worker. `anchor` is called in this Worker by the person's own
// route, and `status` by the operator's (home.ts). Settings: ACCOUNT_EMAIL, ISSUER_SENDER, TOWN_FINALITY, the key service.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { finalitySource, jsonRpc, pinnedChainPort } from '@ap-home/shared/verified-chain';
import type { Hex } from 'viem';
import { interactionsSignTypedHash, type Env } from '../index.js';
import { issuerSenderPorts } from '../issuer-sender-worker.js';
import { issuerSenderPins, senderCaller } from '../issuer-sender.js';
import { standingStands } from './approval.js';
import { createAccountEmailKey, type AccountEmailKey } from './key.js';
import { parseAccountEmailSettings } from './settings.js';

/** Throws `account_email_not_configured` when the settings name another issuer or chain than this runtime's sender. */
export function accountEmailKey(env: Env): AccountEmailKey {
  const s = parseAccountEmailSettings(env.ACCOUNT_EMAIL);
  try {
    const pins = issuerSenderPins(env.ISSUER_SENDER), sender = issuerSenderPorts(env);
    if (pins.issuer !== s.issuer || pins.chainId !== s.chainId) throw Error();
    const chain = pinnedChainPort({ chainId: pins.chainId, epoch: pins.townEpoch, rpc: jsonRpc(env.RPC_URL!.trim()), finality: finalitySource({ binding: env.TOWN_FINALITY, url: env.TOWN_FINALITY_URL }) });
    return createAccountEmailKey(s, {
      now: () => Math.floor(Date.now() / 1000), caller: senderCaller, chain, stands: () => standingStands(s, chain),
      signTypedDigest: (digest) => interactionsSignTypedHash(env, digest), build: sender.build, signOperation: sender.sign,
    });
  } catch { throw Error('account_email_not_configured'); }
}

export class AccountEmailKeyHolder extends WorkerEntrypoint<Env> {
  override async fetch(): Promise<Response> { return new Response(null, { status: 404 }); }
  async sign(cmd: unknown, token: string): Promise<Hex> {
    try { return await accountEmailKey(this.env).sign(cmd, token); }
    catch (e) {
      const word = e instanceof Error && /^account_email_[a-z_]{3,40}$/.test(e.message) ? e.message : 'account_email_unavailable';
      console.log(JSON.stringify({ accountEmailKey: word }));
      throw Error(word);
    }
  }
}
