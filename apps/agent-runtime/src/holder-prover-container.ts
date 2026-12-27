// THE HOLDER'S PROVER CONTAINER (private-scripture W4) — the Node prover beside this Worker, never inside it: the OpenAC 1k
// Prepare proving key is 274 MB. One instance, named `holder-prover`; it sleeps after an idle hour and the first presentation
// after that pays a cold start and its own Prepare (its spare pool lives in memory). The Worker reaches it only as
// `POST /present` and `POST /warm`, under the secret it hands the Container at start. What the Container is given: the
// scoped presentation caller, chain and tenant IDs and the internal
// gate credential. The external authority alone supplies evidence to AKCS.
import { evidenceCaller } from './evidence/client.js';
import { Container } from '@cloudflare/containers';
import type { Env } from './index.js';

export class HolderProverContainer extends Container<Env> {
  override defaultPort = 8080;
  override sleepAfter = '1h';
  override enableInternet = true;
  override async fetch(req: Request): Promise<Response> {
    const e = this.env as unknown as Record<string, string | undefined>;
    const release = evidenceCaller(e, 'holder');
    if (!release) return new Response('presentation release unavailable', { status: 503 });
    if (!e.PROVER_SECRET?.trim()) return new Response('prover unavailable', { status: 503 });
    this.envVars = {
      PROVER_SECRET: e.PROVER_SECRET,
      PRESENTATION_RELEASE_ORIGIN: release.url,
      PRESENTATION_RELEASE_TOKEN: release.token,
      AKCS_TENANT_ID: release.tenantId,
      CHAIN_ID: String(release.chainId),
    };
    return super.fetch(req);
  }
}
