// THE PRESENTER, as a private Worker (presenter.ts; Ring 0 spec 467 §4). One per estate, in the operator's account. No
// route and no public hostname; the estate runtime binds it as `CREDENTIAL_PRESENTER`.
//
// Variable (data): PRESENTER_CONFIG (`presenterConfig`), UNIVERSAL_SIGNATURE_VALIDATOR, TOWN_EPOCH.
// Secrets: RPC_URL (this Worker's own chain reader), AKCS_PRESENT_TOKEN (its one key-service caller: ES256_SHA256 on the
//   presentation key), RELEASE_TOKEN (its own row at the release signer).
// Bindings: TOWN_FINALITY, RELEASE_SIGNER (the private network service), PRESENTER_LEDGER (this Worker's Durable Object).
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { createAkcsEs256Signer, loadSecret, staticTokenProvider } from '@agenticprimitives/key-custody';
import type { Address } from 'viem';
import { privateCredentialJson } from '../private-credential-service.js';
import { liveChecksOver } from './chain.js';
import { objectLedger, type LedgerStorage } from './object-ledger.js';
import { chainJudgement, operatorBatch, operatorChain, type OperatorChainEnv } from './operator-chain.js';
import { createPresenter, presenterConfig, type PresenterConfig, type PresenterPorts } from './presenter.js';
import { releaseClient, type ReleaseBinding } from './release-signer.js';

interface ObjectNamespace<T> { idFromName(name: string): unknown; get(id: unknown): T }
export interface PresenterEnv extends OperatorChainEnv {
  PRESENTER_CONFIG: string;
  UNIVERSAL_SIGNATURE_VALIDATOR: string;
  AKCS_PRESENT_TOKEN: string;
  RELEASE_SIGNER: ReleaseBinding;
  RELEASE_TOKEN: string;
  PRESENTER_LEDGER: ObjectNamespace<{ consume(keys: readonly string[]): Promise<boolean> }>;
}
export const PRESENTER_URL = 'https://credential-presenter.internal/v1/present';
const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };

/** The ports from this Worker's settings. Throws `presenter_not_configured`. */
export function presenterPorts(env: PresenterEnv, config: PresenterConfig): PresenterPorts & { settled(): Promise<boolean> } {
  const token = env.AKCS_PRESENT_TOKEN?.trim(), validator = env.UNIVERSAL_SIGNATURE_VALIDATOR as Address;
  if (!token || !env.PRESENTER_LEDGER || typeof env.RELEASE_SIGNER?.fetch !== 'function' || !/^0x[0-9a-fA-F]{40}$/.test(validator ?? '')) throw Error('presenter_not_configured');
  const release = releaseClient(env.RELEASE_SIGNER, env.RELEASE_TOKEN?.trim());
  const head = chainJudgement(() => ({ port: operatorChain(env, config.chainId), batch: operatorBatch(env) }));
  head.begin();
  let key: ReturnType<typeof createAkcsEs256Signer> | undefined;
  return {
    now: () => Math.floor(Date.now() / 1000),
    checks: async () => liveChecksOver({ chainId: config.chainId, tenantId: config.kms.tenantId, enforcers: config.enforcers } as never, validator, 'issuer', await head.client()),
    // The exit comparison comes first: an approval is spent only on a head that still stands.
    spend: async (approval) => await head.settled() && env.PRESENTER_LEDGER.get(env.PRESENTER_LEDGER.idFromName('presenter')).consume(['approval:' + approval]),
    evidence: release.presentation,
    async sign(message, evidence) {
      key ??= createAkcsEs256Signer({ baseUrl: config.kms.baseUrl, tenantId: config.kms.tenantId, tokenProvider: staticTokenProvider(loadSecret<'akcs-token'>(token)),
        acceptedProtectionLevels: ['CVM_WRAPPED', 'CVM_DERIVED'], maxRetries: 0, timeoutMs: 7000 }, { keyId: config.kms.keyId });
      return (await key).sign(message, evidence);
    },
    settled: head.settled,
  };
}

/** One request, from the estate runtime. Every refusal is one word; nothing of the request is logged. */
export async function presenterRequest(request: Request, config: () => PresenterConfig, ports: (c: PresenterConfig) => PresenterPorts): Promise<Response> {
  try {
    const c = config();
    const token = /^Bearer ([\w-]{43,256})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (request.method !== 'POST' || request.url !== PRESENTER_URL || !token || ['cookie', 'origin', 'sec-fetch-site'].some((n) => request.headers.has(n))) throw Error('presentation_refused');
    const seen = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    let differ = 0; for (let i = 0; i < 64; i++) differ |= seen.charCodeAt(i) ^ c.caller.tokenHash.charCodeAt(i);
    const now = Math.floor(Date.now() / 1000);
    if (differ || c.caller.validFrom > now || c.caller.expiresAt <= now) throw Error('presentation_refused');
    const body = await privateCredentialJson(request, 256 * 1024);
    return Response.json(await createPresenter(c, ports(c))(body), { headers });
  } catch (e) {
    const word = e instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(e.message) ? e.message : 'presentation_unavailable';
    console.warn(JSON.stringify({ kind: 'presenter_refused', error: word }));
    return Response.json({ error: word }, { status: word.endsWith('unavailable') ? 503 : 403, headers });
  }
}

export class PresenterLedger extends DurableObject<PresenterEnv> {
  #ledger() { return objectLedger((this.ctx as unknown as { storage: LedgerStorage }).storage); }
  async consume(keys: readonly string[]) { return this.#ledger().consume(keys); }
  override async alarm(): Promise<void> { await this.#ledger().sweep(); }
  override async fetch(): Promise<Response> { return new Response(null, { status: 404 }); }
}
export default class CredentialPresenter extends WorkerEntrypoint<PresenterEnv> {
  override async fetch(request: Request): Promise<Response> {
    return presenterRequest(request, () => presenterConfig.parse(JSON.parse(this.env.PRESENTER_CONFIG)), (c) => presenterPorts(this.env, c));
  }
}
