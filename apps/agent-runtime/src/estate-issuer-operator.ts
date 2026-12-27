// THE OPERATOR'S TWO CALLS TO THE ESTATE ISSUER'S HOST, through the Worker that holds the binding
// (docs/runbooks/connect-credential-acts.md "The operator's calls").
//
//   POST /ops/estate-issuer/status     is the issuer enrolled, has it issued its founding credential, the clock, the lists
//   POST /ops/estate-issuer/enrol      enrolment at sequence 1; safe to repeat; `pending` means call again
//
// The issuer's host is a private entrypoint of the estate's vault Worker: it has no route. The estate runtime binds
// it (`ESTATE_MEMBERSHIP_ISSUER`) for issuance, so the runtime is where an operator's call can reach it. This relay
// adds no authority and holds no token: it forwards the operator's own bearer token, and the host checks it against
// the SHA-256 it pins (`operatorSha256`), in constant time. The runtime's issuance token opens neither call.
//
// Only these two. A status command (suspend, reinstate, revoke) is not relayed from a public host.
import type { MembershipService } from './estate-membership-home.js';

const ACTS = new Set(['status', 'enrol']);
const answer = (status: number, body: unknown) => Response.json(body, { status, headers: { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });

export async function relayIssuerOperator(env: { ESTATE_MEMBERSHIP_ISSUER?: MembershipService }, request: Request, act: string): Promise<Response> {
  const bearer = request.headers.get('authorization') ?? '';
  // A browser never makes this call: no cookie, no page origin.
  if (!ACTS.has(act) || request.method !== 'POST' || !/^Bearer [\w-]{43,128}$/.test(bearer) ||
      ['cookie', 'origin', 'sec-fetch-site'].some((h) => request.headers.has(h))) return answer(403, { error: 'membership_issue_refused' });
  const text = await request.text().catch(() => 'x');
  if (text !== '' && text !== '{}') return answer(403, { error: 'membership_issue_refused' });
  const host = env.ESTATE_MEMBERSHIP_ISSUER;
  if (typeof host?.fetch !== 'function') return answer(503, { error: 'issuer_host_not_bound' });
  let reply: Response;
  try {
    reply = await host.fetch(new Request('https://estate-membership-issuer.internal/v1/estate-issuer/' + act, { method: 'POST',
      headers: { authorization: bearer, 'content-type': 'application/json' }, body: '{}' }));
  } catch { return answer(503, { error: 'issuer_host_unavailable' }); }
  if (reply.status !== 200) return answer(403, { error: 'membership_issue_refused' });
  return answer(200, await reply.json().catch(() => null));
}
