// Private deployment only: no route, no workers.dev host, reached through the runtime's `ESTATE_MEMBERSHIP_ISSUER`
// service binding. It carries the runtime's three membership calls to the estate's issuer harness on the managed
// operator host over this installation's private VPC service. It holds no token and decides nothing: the harness
// authenticates the runtime's own caller token (membershipIssuanceEndpoint) and every answer is the harness's.
interface Env { MEMBERSHIP_VPC: { fetch(request: Request): Promise<Response> } }

const refused = () => Response.json({ error: 'membership_issue_refused' }, { status: 403, headers: { 'cache-control': 'private, no-store' } });

export async function relayMembership(request: Request, env: Env): Promise<Response> {
  try {
    const path = /^https:\/\/estate-membership-issuer\.internal(\/v1\/estate-membership\/(?:open|record|advance))$/.exec(request.url)?.[1];
    const bearer = request.headers.get('authorization') ?? '';
    if (!path || request.method !== 'POST' || !/^Bearer [\w-]{43,128}$/.test(bearer) ||
        !/^application\/json(?:;|$)/.test(request.headers.get('content-type') ?? '') ||
        ['cookie', 'origin', 'sec-fetch-site'].some((h) => request.headers.has(h))) return refused();
    const body = await request.text();
    if (body.length > 20_000) return refused();
    const response = await env.MEMBERSHIP_VPC.fetch(new Request('http://127.0.0.1:8794' + path, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-ap-authorization': bearer }, body }));
    const text = await response.text();
    if (response.status !== 200 || response.redirected || text.length > 20_000) return refused();
    return new Response(text, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' } });
  } catch {
    return refused();
  }
}

export default { fetch: relayMembership };
