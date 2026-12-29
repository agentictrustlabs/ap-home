// THE ESTATE'S CREDENTIAL TYPE DOCUMENTS, at the Home's own origin (Ring 0 spec 465 D1, §6.2.4 row 10).
//
// Every row of the estate's credential type table (apps/agent-runtime/src/estate-credential-types.ts) names public
// resources under `<home>/credentials/<resource>/`. A verifier fetches them; until now nothing served them.
//
//   GET /credentials/<resource>/subject.json      the subject schema `definition.jsonSchema.uri` names
//   GET /credentials/<resource>/definition.json   the row's `CredentialTypeDefinitionV1`
//   GET /credentials/<resource>/policy.json       the row's `CredentialTypePolicyV1`
//   GET /credentials/terms/v1                     the JSON-LD terms a row's credential carries inline
//
// Static and deterministic: each body is the JCS form of what the row's `profile(homeOrigin)` builds, so its digest is
// the one the definition, the policy and the issuer's pins already carry. Nothing is read from a store, a session or
// a chain, and nothing here names an issuer, a holder or a credential. Public, credential-less GETs.
//
// `/types/<digest>.json` stays what it is (credential-types.ts): the operator's signed release, checked against its
// pin. `estateCredentialProfiles(origin)` below is the input for that release, so the two never disagree.
import { PERSON_HOMES } from '@ap-home/shared/person-access';
import { jcsCanonicalize } from '@agenticprimitives/types';
import { estateCredentialRowsAt, estateCredentialType } from '../../agent-runtime/src/estate-credential-types';

type Bindings = Readonly<Record<string, string | undefined>>;
const HEADERS = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' };

/** The `{ definition, policy }` pairs of every row for this Home: what `prepareHomeCredentialRelease` signs. */
export const estateCredentialProfiles = (homeOrigin: string) =>
  estateCredentialRowsAt(homeOrigin).map((row) => { const { definition, policy } = row.profile(homeOrigin); return { definition, policy }; });

/** Every document this Home serves for its rows, by path. Built from the row table and from nothing else. */
export function estateCredentialDocuments(homeOrigin: string): ReadonlyMap<string, { body: string; type: string }> {
  const out = new Map<string, { body: string; type: string }>();
  const terms: Record<string, string> = {};
  for (const row of estateCredentialRowsAt(homeOrigin)) {
    const { schema, definition, policy, context } = row.profile(homeOrigin);
    const base = '/credentials/' + row.resource;
    out.set(base + '/subject.json', { body: jcsCanonicalize(schema), type: 'application/schema+json' });
    out.set(base + '/definition.json', { body: jcsCanonicalize(definition), type: 'application/json' });
    out.set(base + '/policy.json', { body: jcsCanonicalize(policy), type: 'application/json' });
    Object.assign(terms, context ?? {});
  }
  // A second evidence policy for the same accredited definition. This
  // reference document is independent of the v1 operator-signed catalog.
  if (PERSON_HOMES.some(h => h.iss === homeOrigin)) {
    const row = estateCredentialType('reserved');
    out.set('/credentials/' + row.resource + '/policy.json', {
      body: jcsCanonicalize(row.profile(homeOrigin).policy), type: 'application/json',
    });
  }
  if (Object.keys(terms).length) out.set('/credentials/terms/v1', { body: jcsCanonicalize({ '@context': terms }), type: 'application/ld+json' });
  return out;
}

export function onEstateCredentialDocumentGet(request: Request, env: Bindings): Response {
  const refuse = (status: number) => new Response(null, { status, headers: { ...HEADERS, 'cache-control': 'no-store' } });
  if (request.method !== 'GET' && request.method !== 'HEAD') return refuse(405);
  const url = new URL(request.url);
  // The documents say this Home's origin in their own bytes, so they are served for that origin only.
  // A Home on Cloudflare is told its domain; one elsewhere is built with its public origin.
  const domain = env.AP_HOME_DOMAIN?.trim(), origin = domain ? 'https://' + domain : env.NEXT_PUBLIC_HOME_ORIGIN?.trim();
  if (!origin || url.origin !== origin || url.href !== url.origin + url.pathname) return refuse(404);
  let documents: ReturnType<typeof estateCredentialDocuments>;
  try { documents = estateCredentialDocuments(url.origin); } catch { return refuse(404); }
  const found = documents.get(url.pathname);
  if (!found) return refuse(404);
  return new Response(request.method === 'HEAD' ? null : found.body, { headers: { ...HEADERS, 'content-type': found.type } });
}
