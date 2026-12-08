// POST /connect/custodies { account } → { ok, custodies } — does THIS session's own credential custody `account` on
// chain? The single custody test the Home's routes ask (`sessionCustodies`), answered for the page that decides whether
// to OFFER a ceremony only the account's custodian can perform (REVIEW2 HOME-integration B1: re-issuing an
// organization's storage grant with the record scopes it predates). It grants nothing: the account's own signature, and
// its object's verification of it, decide whether the ceremony counts. It answers about the asking session only.
import { importJwks } from '@agenticprimitives/connect';
import type { Address } from 'viem';
import { verifySession } from '../_lib/home-session';
import { getServer, ownIssuer, resolveOrigin, type FnContext } from '../_lib/server-broker';
import { sessionCustodies } from '../_lib/session-custody';

const json = (b: unknown, s = 200): Response => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export async function onRequestPost(
  { request, env }: FnContext,
  deps: { custodies?: typeof sessionCustodies } = {},
): Promise<Response> {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return json({ ok: false, error: 'unauthorized' }, 401);
  const { jwks } = await getServer(env);
  const v = await verifySession(token, { keys: await importJwks(jwks), expectedAud: (env as { DEMO_SSO_AUD?: string }).DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
  if (!v.ok) return json({ ok: false, error: 'unauthorized' }, 401);
  const body = (await request.json().catch(() => ({}))) as { account?: string };
  const account = String(body.account ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(account)) return json({ ok: false, error: 'account (address) required' }, 400);
  const custodies = await (deps.custodies ?? sessionCustodies)(env as never, v.session, token, resolveOrigin(request, env), account as Address);
  return json({ ok: true, custodies });
}
