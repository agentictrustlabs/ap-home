// The private agent gate (spec 470) for a Home that runs OUTSIDE this Cloudflare account and so cannot hold a service
// binding. Same trust as the binding: only the Home may attest a sign-in ceremony, so only the Home holds the token.
// The gate behind it stays without a public address, checks every proof itself and keeps the ledger. This Worker
// holds no key, no storage and no decision.
//
// Never log a request, a session, a proof or a record.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { PrivateAgentGate } from '@ap-home/shared/private-agent';

const ACTS = ['open', 'state', 'act', 'archive', 'workspace', 'apps'] as const;
// A record's body is at most 32 KiB; the rest is the proof, the title and the envelope.
const MAX_BODY = 96 * 1024;
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export function privateAgentGateway(gate: PrivateAgentGate, tokenSha256: string): (request: Request) => Promise<Response> {
  if (!/^[0-9a-f]{64}$/.test(tokenSha256)) throw new Error('the private agent gateway needs the digest of its caller\'s token');
  const expected = Buffer.from(tokenSha256, 'hex');
  return async (request) => {
    const url = new URL(request.url);
    const act = ACTS.find((a) => url.pathname === `/v1/private-agent/${a}`);
    if (!act || url.search || request.method !== 'POST') return json(404, { error: 'not_found' });
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
    if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), expected)) return json(401, { error: 'unauthorized' });
    let input: unknown;
    try {
      const text = await request.text();
      if (text.length > MAX_BODY) return json(413, { error: 'too_large' });
      input = JSON.parse(text);
    } catch { return json(400, { error: 'invalid_request' }); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return json(400, { error: 'invalid_request' });
    try {
      // `answer` is always present: a refusal is `null`, which is not the same as no answer.
      const answer = await (gate[act] as (q: unknown) => Promise<unknown>)(input);
      return json(200, { answer: answer ?? null });
    } catch { return json(502, { error: 'private_agent_unavailable' }); }
  };
}

export default {
  fetch: (request: Request, env: { PRIVATE_AGENT_GATE: PrivateAgentGate; CALLER_SHA256: string }): Promise<Response> =>
    privateAgentGateway(env.PRIVATE_AGENT_GATE, env.CALLER_SHA256)(request),
};
