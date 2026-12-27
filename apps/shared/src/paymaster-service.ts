// THE TOWN'S PAYMASTER SIGNS THROUGH ITS CHAIN GATEWAY (ERC-7677) — how a sponsored user operation gets its
// `paymasterAndData` when the town's SmartAgentPaymaster verifies signatures (dev mode off, AIMS operational-keys).
//
// The paymaster's `verifyingSigner` is the TOWN's key, in the town's tenant of the shared key custody. Only the town's
// chain gateway signs with it (ap-town chain-gateway `pm_getPaymasterData`), and only for a token that may send
// transactions — the token this estate already holds in its RPC_URL. So the paymaster service IS the chain RPC: no new
// URL, no new secret. The gateway computes `SmartAgentPaymaster.getHash` itself from the operation; it is never handed
// a hash.
//
// ONE SETTING, NO FALLBACK (ADR-0013). `PAYMASTER_SERVICE`:
//   unset            — no paymaster service: the op carries the paymaster and its gas limits only (a dev-mode paymaster),
//                      or, with PAYMASTER_VERIFYING_SIGNER, the estate's own relayer signs as before (faithnet).
//   "chain-gateway"  — every sponsored op asks RPC_URL's gateway `pm_getPaymasterData`; a refusal is the answer.
// Both named at once, or any other value, is refused: two mechanisms for one signature is the thing ADR-0013 forbids.
// The estate build stamps it from the town's signed deployment record (`verifyingSigner` set: estate-shape.mts).
//
// The composition is the package's (`paymasterService` on agent-account's two builders): it asks for the operation it is
// about to make, refuses an answer for another paymaster or in the v0.6 form, and hashes the operation once, sponsored.
// What stays here is the setting, the one mechanism, and what an error may say.

import type { PackedUserOperation, PaymasterServiceOption } from '@agenticprimitives/agent-account';
import { http, type Address, type Hex } from 'viem';
import { createPaymasterClient, type GetPaymasterDataParameters, type GetPaymasterDataReturnType } from 'viem/account-abstraction';

export const PAYMASTER_SERVICE_CHAIN_GATEWAY = 'chain-gateway' as const;
export type PaymasterServiceSetting = typeof PAYMASTER_SERVICE_CHAIN_GATEWAY;

/**
 * How long the town's paymaster signature must stay good for an operation a PERSON signs in the browser (a deploy, a
 * team's genesis, an approval): the gateway signs for ten minutes unless asked, and such an op can sit longer before it
 * is sent — past `validUntil` the EntryPoint refuses it (AA32). An hour, the most the gateway grants (ap-town
 * chain-gateway, ERC-7677 context `{ validitySeconds }`) and what the estate's own relayer signed for. An op the runtime
 * signs and sends at once needs no more than the default, so it does not ask.
 */
export const BROWSER_SIGNED_VALIDITY_S = 3600;
export const BROWSER_SIGNED_CONTEXT = Object.freeze({ validitySeconds: BROWSER_SIGNED_VALIDITY_S });

/** A setting this code cannot honour. Thrown, never routed around. */
export class PaymasterServiceConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'PaymasterServiceConfigError'; }
}
/** The paymaster service did not sponsor this operation (refused, unreachable, or answered for another paymaster). */
export class PaymasterServiceError extends Error {
  constructor(message: string) { super(message); this.name = 'PaymasterServiceError'; }
}

/** The setting, read. `null`: no paymaster service. Throws on an unknown value or on two mechanisms at once. Pure. */
export function paymasterServiceOf(env: { PAYMASTER_SERVICE?: unknown; PAYMASTER_VERIFYING_SIGNER?: unknown }): PaymasterServiceSetting | null {
  const v = typeof env.PAYMASTER_SERVICE === 'string' ? env.PAYMASTER_SERVICE.trim() : '';
  if (!v) return null;
  if (v !== PAYMASTER_SERVICE_CHAIN_GATEWAY) throw new PaymasterServiceConfigError(`PAYMASTER_SERVICE="${v}" is not a paymaster service this code knows (only "${PAYMASTER_SERVICE_CHAIN_GATEWAY}")`);
  const own = typeof env.PAYMASTER_VERIFYING_SIGNER === 'string' ? env.PAYMASTER_VERIFYING_SIGNER.trim() : '';
  if (own) throw new PaymasterServiceConfigError('PAYMASTER_SERVICE and PAYMASTER_VERIFYING_SIGNER are both set: the town\'s gateway signs, or this estate\'s relayer does — never both (ADR-0013)');
  return v;
}

/** What answers ERC-7677 `pm_getPaymasterData`: viem's paymaster client in production, a fake in a test. */
export interface PaymasterDataSource {
  getPaymasterData(parameters: GetPaymasterDataParameters): Promise<GetPaymasterDataReturnType>;
}

/** Strips the URL (and so its `?k=` token) out of anything said about a failed call. Pure. */
export function redactUrl(text: string, url: string): string {
  let out = text;
  if (url) out = out.split(url).join('<chain gateway>');
  return out.replace(/([?&](?:k|key|token)=)[^&\s"'<>]+/gi, '$1<redacted>');
}

/**
 * The ERC-7677 client for a paymaster service at `url` — the chain gateway, with the caller's own token in the URL.
 * viem's client; every error it raises is re-said without the URL, because the URL carries the token.
 */
export function erc7677PaymasterSource(url: string, fetchFn?: typeof fetch): PaymasterDataSource {
  const client = createPaymasterClient({ transport: http(url, { retryCount: 0, ...(fetchFn ? { fetchFn } : {}) }) });
  return {
    async getPaymasterData(parameters) {
      try {
        return await client.getPaymasterData(parameters);
      } catch (e) {
        const err = e as { details?: unknown; shortMessage?: unknown; message?: unknown };
        const said = String(err.details || err.shortMessage || err.message || e);
        throw new PaymasterServiceError(`the town's paymaster service did not sponsor this operation: ${redactUrl(said, url).slice(0, 300)}`);
      }
    },
  };
}

/** The two builders this wraps — an `AgentAccountClient` has them. */
type Builders = {
  buildCallUserOp(opts: { paymaster: Address; verifyingPaymaster?: unknown; paymasterService?: PaymasterServiceOption } & Record<string, unknown>): Promise<{ userOp: PackedUserOperation; userOpHash: Hex; sender: Address }>;
  buildDeployUserOpForAgentAccount(opts: { paymaster: Address; verifyingPaymaster?: unknown; paymasterService?: PaymasterServiceOption } & Record<string, unknown>): Promise<{ userOp: PackedUserOperation; userOpHash: Hex; sender: Address }>;
};

export interface PaymasterServiceOptions {
  /** `paymasterServiceOf(env)`. null leaves the client as it is. */
  setting: PaymasterServiceSetting | null;
  /** The chain RPC — for "chain-gateway", the paymaster service itself (its token authenticates the caller). */
  rpcUrl: string;
  /** The ERC-7677 context sent with every operation this client builds: `BROWSER_SIGNED_CONTEXT` for one a person signs
   *  in the browser; omitted, the service's default lifetime. */
  context?: unknown;
  /** Tests: the paymaster service. Default: viem's ERC-7677 client at rpcUrl. */
  source?: PaymasterDataSource;
}

/**
 * The client, with every sponsored operation it builds signed by the paymaster service — or unchanged when the setting
 * is null. Both builders are wrapped in place (so `buildUserOp`, which calls `buildCallUserOp`, is too). A caller that
 * hands a builder `verifyingPaymaster` under a paymaster service is refused: that is the second mechanism.
 */
export function withPaymasterService<C extends Builders>(client: C, o: PaymasterServiceOptions): C {
  if (!o.setting) return client;
  if (o.setting !== PAYMASTER_SERVICE_CHAIN_GATEWAY) throw new PaymasterServiceConfigError(`unknown paymaster service ${String(o.setting)}`);
  if (!o.rpcUrl) throw new PaymasterServiceConfigError('PAYMASTER_SERVICE is chain-gateway but there is no RPC_URL to ask');
  const source = o.source ?? erc7677PaymasterSource(o.rpcUrl);
  const paymasterService: PaymasterServiceOption = { client: source, ...(o.context === undefined ? {} : { context: o.context }) };
  const wrap = <K extends keyof Builders>(name: K): void => {
    const build = client[name].bind(client) as Builders[K];
    (client as Builders)[name] = (async (opts: Parameters<Builders[K]>[0]) => {
      if (opts.verifyingPaymaster) throw new PaymasterServiceConfigError('this operation names its own paymaster signer, but the town\'s paymaster service signs here');
      return build({ ...opts, paymasterService });
    }) as Builders[K];
  };
  wrap('buildCallUserOp');
  wrap('buildDeployUserOpForAgentAccount');
  return client;
}
