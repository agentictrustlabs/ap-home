// THE KEY SERVICE'S RELEASE SIGNER, as a private Worker (release-signer.ts; Ring 0 spec 465 §6.2.3, the direct
// arrangement). One per key service, in the operator's account. No route and no public hostname: it is reached only
// by service binding, from each estate's signer Worker (`RELEASE_SIGNER`).
//
// WHAT IT HOLDS. The issuance evidence key and the revision approval key, as two secrets, each held to the public
// half the configuration pins. No key-service caller, no chain reader, no ledger.
//
// Variables (data): RELEASE_CONFIG (`releaseSignerConfig`: both authorities' issuer, audience and public key, and
//   one row per estate).
// Secrets: RELEASE_EVIDENCE_PRIVATE_JWK, RELEASE_REVISION_PRIVATE_JWK.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { createReleaseSigner, releaseKey, releaseSignerConfig, releaseSignerRequest, type ReleaseSigner } from './release-signer.js';

export interface ReleaseSignerEnv {
  RELEASE_CONFIG: string;
  RELEASE_EVIDENCE_PRIVATE_JWK: string;
  RELEASE_REVISION_PRIVATE_JWK: string;
}

/** The signer from this Worker's settings. Throws `release_not_configured`. */
export async function releaseSignerOf(env: ReleaseSignerEnv, now: () => number = () => Math.floor(Date.now() / 1000)): Promise<ReleaseSigner> {
  let parsed: unknown;
  try { parsed = JSON.parse(env.RELEASE_CONFIG); } catch { throw Error('release_not_configured'); }
  const config = releaseSignerConfig(parsed);
  const [evidence, revision] = await Promise.all([
    releaseKey(env.RELEASE_EVIDENCE_PRIVATE_JWK, config.evidence.publicKeyJwk), releaseKey(env.RELEASE_REVISION_PRIVATE_JWK, config.revision.publicKeyJwk)]);
  return createReleaseSigner(config, { now, evidence, revision });
}

export default class ReleaseSignerWorker extends WorkerEntrypoint<ReleaseSignerEnv> {
  #signer: Promise<ReleaseSigner> | undefined;
  override async fetch(request: Request): Promise<Response> {
    return releaseSignerRequest(request, () => {
      const made = (this.#signer ??= releaseSignerOf(this.env));
      made.catch(() => { this.#signer = undefined; });
      return made;
    });
  }
}
