// POST /connect/org-invite/redeem — collect an email invitation's grant (spec 315 invite).
//
//   body: { token, org }
//   no session                      → { status:'needs-otp', org }
//   session of the invited home     → { ok, status:'granted', org, memberAccessDelegation, relationshipOffer? }
//   session of any other home       → { status:'not-invited', org }
//
// THIS ROUTE NEVER MINTS A SESSION (GC audit 2026-11-25, C-1; closes security audit H-02 for good).
//
// It used to treat the link as proof of the inbox and mint a custody-grade session for the account derived from
// the record's `emailHash`. But the record lives in the ORG's vault and any steward of that org writes it — with
// an `emailHash` of their choosing (the runtime's `invite.token` / `invite.put` take a steward's data as given,
// and a person is a steward of their own principal). So a signed-in person could write an invitation naming a
// victim's email hash, redeem it, and hold a session the key service signs for as the victim. The 2026-11-04 fix
// stopped ANONYMOUS writes of the record; a steward's write was still trusted here.
//
// A record an org's steward can write proves what the ORG says, never who the caller is. So the invitee proves
// the inbox the way every email sign-in does — the emailed code — and then presents that session here. The only
// thing this route hands over is the steward's pre-signed org→invitee grant, and only to the session whose
// account is the grant's delegate. Handing it over confers nothing by itself: the organization's interactions
// object re-verifies delegator, delegate, signature and revocation on chain when it is presented.
import { importJwks } from '@agenticprimitives/connect';
import { verifySession } from '../_lib/home-session';
import { getServer, ownIssuer, type FnContext } from '../_lib/server-broker';
import { invitedAgentFromGrant } from '../../src/lib/email-invite-home';
import { orgVault } from '../lib/org-vault';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization' };
const json = (b: unknown, s = 200): Response =>
  new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', ...cors } });

export const onRequestOptions = async (): Promise<Response> => new Response(null, { status: 204, headers: cors });

/** The signed-in person's account, from a Home session this Home issued — or null. */
async function personFrom(request: Request, env: FnContext['env']): Promise<string | null> {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const { jwks } = await getServer(env);
  const keys = await importJwks(jwks);
  const v = await verifySession(token, { keys, expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
  if (!v.ok) return null;
  return (v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase() || null;
}

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as { token?: string; org?: string } | null;
  const token = (body?.token ?? '').trim();
  const org = (body?.org ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{40,80}$/.test(token)) return json({ error: 'invalid token' }, 400);
  if (!/^0x[0-9a-f]{40}$/.test(org)) return json({ error: 'invite link missing its organization' }, 400);

  // No session: the link alone opens nothing. The invitee verifies the email by code, then calls again.
  const person = await personFrom(request, env);
  if (!person) return json({ status: 'needs-otp', org });

  type InviteRecord = { expiresAt?: number; status?: string; memberAccessDelegation?: { delegate?: string }; relationshipOffer?: unknown };
  const read = async (): Promise<InviteRecord | null | 'unreachable'> => {
    try {
      const vault = await orgVault(env, org);
      return vault ? ((await vault.get(`org.invite:${token}`)) as InviteRecord | null) : null;
    } catch {
      return 'unreachable';
    }
  };
  const rec = await read();
  if (rec === 'unreachable') return json({ error: 'this invitation could not be read just now; try again' }, 502);
  if (!rec) return json({ error: 'this invitation has expired or was already used' }, 404);
  if (typeof rec.expiresAt === 'number' && rec.expiresAt < Date.now()) return json({ error: 'this invitation has expired' }, 404);
  if (rec.status === 'declined') return json({ error: 'this invitation was declined' }, 409);

  // The grant names one account. Only that account's own session collects it.
  const invited = invitedAgentFromGrant(rec.memberAccessDelegation);
  if (!invited || invited !== person) return json({ status: 'not-invited', org });

  // Best-effort: mark the org's tracking record redeemed (who accepted). Only the status fields: the runtime
  // refuses anything else from a token holder (H-02). The invitation stays readable so a second visit works.
  try {
    const vault = await orgVault(env, org);
    if (vault) await vault.set(`org.invite:${token}`, { status: 'redeemed', agent: person, redeemedAt: Date.now() });
  } catch { /* tracking is best-effort */ }

  const relationshipOffer = rec.relationshipOffer ?? null;
  return json({ ok: true, status: 'granted', org, memberAccessDelegation: rec.memberAccessDelegation, ...(relationshipOffer ? { relationshipOffer } : {}) });
};
