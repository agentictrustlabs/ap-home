// /connect/credential-delivery — hand a credential ABOUT an organization to that organization's own object.
//
// A validator (a Salt Exchange vetter) approves a validated registration at Home and MyOrgWallet issues it. The
// validator is not the organization's steward, and Home writes no vault: this route only forwards the credential, with
// the signed-in person's session, to the organization's object (`credential.receive`). That object verifies the issuer,
// the subject, the kind of credential and the validator's recorded role itself, and keeps it under its own grant.
// Nothing here decides. Home session only: an app's token is refused here and again by the object.
//
//   POST { org, check: true }                         → { ok, receivable } | { ok:false, needsEnable, error }
//   POST { org, sdJwt, delivery, salt, binding }      → { ok, hash, received } | { ok:false, error }
import { personFromBearer } from '../_lib/person-bearer';
import type { FnContext } from '../_lib/server-broker';
import { callInteractions } from './channels';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export async function credentialDelivery({ request, env }: FnContext): Promise<Response> {
  // The policy names a route only to satisfy the verifier: whatever app it admits is refused on the next line.
  const who = await personFromBearer(request, env, { apps: 'listed', route: 'library' });
  if (!who || who.via !== 'session') return json({ ok: false, error: 'Sign in at FaithNet Home to deliver a credential.' }, 401);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const org = String(body?.org ?? '').toLowerCase();
  if (!body || !/^0x[0-9a-f]{40}$/.test(org) || org === who.person)
    return json({ ok: false, error: 'Name the organization the credential is about.' }, 400);
  const payload = body.check === true
    ? { check: true }
    : { sdJwt: body.sdJwt, delivery: body.delivery, salt: body.salt, binding: body.binding };
  const out = await callInteractions(env, org, 'credential.receive', { session: who.token, ...payload });
  return json(out.status === 200 ? out.body : { ok: false, ...out.body }, out.status);
}
