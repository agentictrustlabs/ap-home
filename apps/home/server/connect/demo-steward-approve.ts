// POST /connect/demo-steward-approve — a DEVELOPMENT estate's demo steward approves a passkey-less demo persona's own
// high-risk act (aims-w2 H12 × owner rule 2026-12-02: "no security fix may cost a demo persona a flow on a dev estate";
// review B1 option (a), owner-chosen).
//
// Her own approval counts only from an account whose custody holds a passkey (spec 448 §0). A demo persona's custodian is
// an EOA key this Home holds, so the runtime asks the estate's declared DEMO STEWARD — a distinct demo persona — instead.
// The Home never signs HER key under the steward's name (AskFlyout shows "waiting on <signer>" for any prompt whose
// signer is not her). This route signs with the STEWARD PERSONA'S OWN key, through the same persona-signing machinery
// /connect/persona-sign and demo-signin already use (`signDigestAsDemoPersona`): no wider than what a development estate
// already allows — anyone can demo-signin as the steward there. The runtime then receives a genuine distinct-party
// signature and judges it as it judges every steward's (ERC-1271 by the steward, its stewardship re-read on chain). It
// is never her voice.
//
//   {}                                  → { ok, steward }                  probe: does this estate have one?
//   { addressee, runRef, digest }       → { ok, signer, signature, approvedBy: 'demo-steward' }
//
// Refused unless ALL hold, each decided here, server-side:
//   1. the estate is DEVELOPMENT — `ESTATE_STAGE` exactly "development" AND the demo-persona routes are on
//      (`DEMO_PERSONAS_ENABLED`), both written by the builder from `estates/<id>.estate.json`; no client flag is read;
//   2. the estate declares a demo steward (`DEMO_APPROVAL_STEWARD`), this Home holds its persona key, and that key may
//      sign here (`demoPersonaMaySign`);
//   3. the caller has a valid Home session; the run is read from the runtime UNDER THAT SESSION (`GET /harness/run`,
//      which answers only a run she may resume) and is parked on a SIGNATURE whose digest is the one asked and whose
//      signer is the declared steward — the runtime's own record of its binding digest, never the browser's word;
//   4. the steward's stewardship of HER verifies on chain (`verifiedStewardship`: her ERC-1271 over the wire, unrevoked).
// A production estate — or any Home without all of the above — answers 404 and signs nothing.
import { importJwks } from '@agenticprimitives/connect';
import type { Hex } from '@agenticprimitives/types';
import { verifySession } from '../_lib/home-session';
import { getServer, ownIssuer, type FnContext } from '../_lib/server-broker';
import { demoPersonaFor, demoPersonaMaySign, demoPersonasEnabled, signDigestAsDemoPersona } from '../_lib/demo-custody';
import { personaMayBe } from '../_lib/demo-subject';
import { verifiedStewardship } from '../_lib/steward-record';

const ADDR = /^0x[0-9a-f]{40}$/;
const json = (b: unknown, s = 200): Response => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });

/** The estate's declared demo steward, or null when this Home is not a development estate that declares one. Server-side
 *  only: the stage and the steward are the estate declaration's, written to the Home by the builder. */
export function declaredDemoSteward(env: FnContext['env']): string | null {
  if (!demoPersonasEnabled(env) || env.ESTATE_STAGE !== 'development') return null;
  const s = String(env.DEMO_APPROVAL_STEWARD ?? '').toLowerCase();
  return ADDR.test(s) ? s : null;
}

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const steward = declaredDemoSteward(env);
  if (!steward) return json({ error: 'no_demo_steward', detail: 'this Home is not a development estate with a declared demo steward' }, 404);
  const stewardPersona = demoPersonaFor(env, steward);
  if (!stewardPersona || !demoPersonaMaySign(env, stewardPersona)) return json({ error: 'no_demo_steward', detail: 'this Home holds no key for the declared demo steward' }, 404);

  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return json({ error: 'session required' }, 401);
  const { jwks } = await getServer(env);
  const v = await verifySession(token, { keys: await importJwks(jwks), expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env) }, env);
  if (!v.ok) return json({ error: 'invalid session' }, 401);
  const person = (v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase();
  if (!person) return json({ error: 'no person address in token sub' }, 401);
  if (person === steward) return json({ error: 'the demo steward does not approve its own acts here' }, 403);

  const body = (await request.json().catch(() => null)) as { addressee?: string; runRef?: string; digest?: string } | null;
  if (!body?.digest) return json({ ok: true, steward });
  const addressee = String(body.addressee ?? '').toLowerCase();
  const runRef = String(body.runRef ?? '');
  const digest = String(body.digest).toLowerCase();
  if (!ADDR.test(addressee) || !runRef || !/^0x[0-9a-f]{64}$/.test(digest)) return json({ error: 'addressee, runRef and a 32-byte digest are required' }, 400);

  const base = (env.A2A_CUSTODY_URL ?? process.env.DEMO_A2A_URL)?.trim().replace(/\/+$/, '');
  if (!base) return json({ error: 'runtime_not_configured' }, 503);
  // 3 — the runtime's own record of what this parked run of HERS is waiting on.
  const q = new URLSearchParams({ session: token, addressee, runRef });
  const r = await fetch(`${base}/harness/run?${q}`).catch(() => null);
  const run = r ? ((await r.json().catch(() => null)) as { ok?: boolean; awaiting?: { kind?: string; digest?: string; signer?: string; expiresAt?: number } | null } | null) : null;
  if (!r || !r.ok || !run?.ok) return json({ error: 'run_unreadable', detail: `the run could not be read under your session (${r?.status ?? 'unreachable'})` }, r && r.status >= 400 && r.status < 500 ? 403 : 503);
  const awaiting = run.awaiting;
  if (awaiting?.kind !== 'signature') return json({ error: 'not_waiting', detail: 'that run is not waiting on a signature' }, 409);
  if (String(awaiting.digest ?? '').toLowerCase() !== digest) return json({ error: 'digest_mismatch', detail: 'that is not the digest your run is waiting on' }, 403);
  if (String(awaiting.signer ?? '').toLowerCase() !== steward) return json({ error: 'not_the_steward', detail: 'your run is not waiting on the estate\'s demo steward' }, 403);
  if (typeof awaiting.expiresAt === 'number' && awaiting.expiresAt <= Date.now()) return json({ error: 'expired', detail: 'that request has expired — ask again' }, 409);

  // 4 — the steward's stewardship of her, on chain.
  const wire = await verifiedStewardship(env as never, steward, person).catch(() => null);
  if (!wire) return json({ error: 'no_stewardship', detail: 'the demo steward holds no stewardship of you that verifies on chain — the estate has not provisioned it' }, 403);

  if (!(await personaMayBe(env, stewardPersona, steward))) return json({ error: 'demo_custody_unverified' }, 403);
  const signature = await signDigestAsDemoPersona(env, stewardPersona, digest as Hex);
  console.log(`[demo-steward-approve] ${steward} approved ${digest} for ${person} (run ${runRef} on ${addressee})`);
  return json({ ok: true, signer: steward, signature, approvedBy: 'demo-steward' });
};
