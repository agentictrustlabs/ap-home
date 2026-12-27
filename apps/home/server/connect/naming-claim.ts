// CLAIM A NAME THE ESTATE PAYS FOR, IN ONE REQUEST — POST /connect/naming-claim (Ring 0 spec 466).
//
// The person clicked Claim. This Home then answers two questions it used to be asked one after the other: may this
// person have a ticket for this name (`naming-ticket`), and does the estate pay for it (`estate-pay`). Each keeps every
// check it has, in the same order, because each is that route's own handler: the payment gate is given the ticket the
// naming gate has just signed, and still recovers its signer, owner, payer and expiry, asks Commons again whether this
// person's claim is unused, and reads the chain. What goes is the trip back to the browser between them, and the wait
// for the payment's own look at the session, which starts with the ticket.
//
// A refused half is the answer, and a refused payment returns no ticket. A payment the person must approve first (an
// accredited badge) is not made here: it keeps its two steps, because the person reads its terms between them.
import { onRequestPost as askTicket, onRequestOptions } from './naming-ticket';
import { defaultDeps, makeEstatePay, type EstatePayDeps, type EstatePayEnv } from './estate-pay';
import type { FnContext } from '../_lib/server-broker';

export { onRequestOptions };

interface Body { label?: string; tld?: string; owner?: string; declares?: boolean; /** the domain rule's proof, for the ticket alone */ email?: string; /** the badge's email, for the payment alone */ badgeEmail?: string }

export function makeNamingClaim(deps: EstatePayDeps = defaultDeps, ticket: typeof askTicket = askTicket) {
  return async (c: FnContext): Promise<Response> => {
    const { request, env } = c;
    const body = (await request.clone().json().catch(() => ({}))) as Body;
    const headers = new Headers(request.headers);
    headers.delete('content-length'); // each half gets its own body
    const send = (b: unknown) => new Request(request.url, { method: 'POST', headers, body: JSON.stringify(b) });
    const session = deps.session(request, env as unknown as EstatePayEnv);
    session.catch(() => undefined); // judged by the payment gate, after the ticket
    // Only these fields: a preview, another payer or a payment's approval cannot be asked for here.
    const t = await ticket({ ...c, request: send({ label: body.label, tld: body.tld, owner: body.owner, payer: body.owner, desk: true, declares: body.declares === true, ...(body.email ? { email: body.email } : {}) }) });
    if (!t.ok) return t;
    const signed = (await t.json()) as { ticket: Record<string, string>; signature: string; declare?: true };
    const paid = await makeEstatePay({ ...deps, session: () => session })({
      request: send({ kind: 'naming', ticket: signed.ticket, ticketSignature: signed.signature, ...(body.badgeEmail ? { email: body.badgeEmail } : {}) }), env,
    });
    if (!paid.ok || !signed.declare) return paid;
    return new Response(JSON.stringify({ ...((await paid.json()) as object), declare: true }), { status: 200, headers: paid.headers });
  };
}
export const onRequestPost = makeNamingClaim();
