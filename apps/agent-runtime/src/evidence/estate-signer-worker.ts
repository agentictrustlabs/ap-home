// THE ESTATE'S SIGNER, as a private Worker (estate-signer.ts; Ring 0 spec 465 §6.2.3, the direct arrangement).
//
// One per estate, in the operator's account. No route and no public hostname. Two Workers bind it:
//   the authority Worker   `ESTATE_SIGNER`, for `/v1/estate-signer/issue`
//   the vault              `ESTATE_PUBLICATION`, for `/v1/estate-signer/publish`
// and, when it signs accreditor lists, each accreditor's status Worker for `/v1/estate-signer/accreditor-list`.
// Every request runs in ONE Durable Object, because the checkers' ledger is synchronous SQLite and a publication is
// one at a time.
//
// Rules (bundled, estate-rules.ts): SIGNER_CONFIG (`estateSignerConfig`). Variable: TOWN_EPOCH.
// Secrets: RPC_URL (this Worker's own chain reader), AKCS_ISSUE_TOKEN, AKCS_STATUS_TOKEN, AKCS_REVISION_TOKEN,
//   AKCS_ACCREDITOR_TOKEN (only with accreditors), RELEASE_TOKEN.
// Bindings: TOWN_FINALITY (service), RELEASE_SIGNER (the private network service to the operator's release signer,
//   shared by every estate), SIGNER_STATION (this Worker's Durable Object).
import { reservedVerifier } from '../reserved-evidence.js';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { ACCOUNT_EMAIL_URLS, accountEmailSign, type SignerWiring } from '../account-email/workers.js';
import { createEstateSigner, estateSignerConfig, keyServiceSigner, signerLedger, STATUS_READ, type SignerSql } from './estate-signer.js';
import { custodyAtVerifiedHead, nameAtVerifiedHead, operatorChain, type OperatorChainEnv } from './operator-chain.js';
import { withEstateRules } from './estate-rules.js';
import { releaseClient, type ReleaseBinding } from './release-signer.js';

interface ObjectNamespace { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } }

export interface EstateSignerEnv extends OperatorChainEnv, SignerWiring {
  SIGNER_CONFIG: string;
  AKCS_ISSUE_TOKEN: string;
  AKCS_STATUS_TOKEN: string;
  AKCS_REVISION_TOKEN: string;
  AKCS_ACCREDITOR_TOKEN?: string;
  RELEASE_SIGNER: ReleaseBinding;
  RELEASE_TOKEN: string;
  SIGNER_STATION: ObjectNamespace;
}

/** The signer from this Worker's settings and one object's SQLite. Throws `estate_signer_not_configured`. */
export function estateSignerOf(env: EstateSignerEnv, sql: SignerSql, now: () => number = Date.now) {
  const config = estateSignerConfig(env.SIGNER_CONFIG);
  const tokens = { issue: env.AKCS_ISSUE_TOKEN?.trim(), status: env.AKCS_STATUS_TOKEN?.trim(), revision: env.AKCS_REVISION_TOKEN?.trim(),
    ...(config.accreditors ? { accreditor: env.AKCS_ACCREDITOR_TOKEN?.trim() } : {}) };
  if (Object.values(tokens).some((t) => !t) || new Set(Object.values(tokens)).size !== Object.values(tokens).length || typeof env.RELEASE_SIGNER?.fetch !== 'function')
    throw Error('estate_signer_not_configured');
  const chain = () => operatorChain(env, config.publication.pins.chainId);
  return createEstateSigner(config, {
    now, ledger: signerLedger(sql, config.publication.pins.estate, () => Math.floor(now() / 1000)),
    sign: keyServiceSigner(config.kms.baseUrl, tokens as never),
    release: releaseClient(env.RELEASE_SIGNER, env.RELEASE_TOKEN?.trim()),
    custodies: custodyAtVerifiedHead(chain), ownsName: nameAtVerifiedHead(chain),
    reserved: order => reservedVerifier(env)(order),
    readCommitment: ({ resolver, issuer, predicate }) => chain().readAtHead<`0x${string}`>({ address: resolver, abi: STATUS_READ, functionName: 'getBytes32Property', args: [issuer, predicate] }),
  });
}

const offline = () => Response.json({ error: 'refused' }, { status: 403, headers: { 'cache-control': 'private, no-store' } });

/** The one object: the ledger and every decision. */
export class EstateSignerStation extends DurableObject<EstateSignerEnv> {
  readonly #env = withEstateRules(this.env);
  #signer: ReturnType<typeof estateSignerOf> | undefined;
  override async fetch(request: Request): Promise<Response> {
    // Account-only Email Verified (account-email/): another route and another standing approval, over this object's one ledger.
    if (request.url === ACCOUNT_EMAIL_URLS.sign && this.#env.ACCOUNT_EMAIL) {
      const config = estateSignerConfig(this.#env.SIGNER_CONFIG);
      return accountEmailSign(request, this.#env, { config: () => config, ledger: () => signerLedger((this.ctx as unknown as { storage: { sql: SignerSql } }).storage.sql, config.publication.pins.estate) });
    }
    try { this.#signer ??= estateSignerOf(this.#env, (this.ctx as unknown as { storage: { sql: SignerSql } }).storage.sql); }
    catch { console.warn(JSON.stringify({ kind: 'estate_signer_refused', error: 'estate_signer_not_configured' })); return offline(); }
    return this.#signer(request);
  }
}

export default class EstateSigner extends WorkerEntrypoint<EstateSignerEnv> {
  override async fetch(request: Request): Promise<Response> {
    if (!this.env.SIGNER_STATION) return offline();
    return this.env.SIGNER_STATION.get(this.env.SIGNER_STATION.idFromName('station')).fetch(request);
  }
}
