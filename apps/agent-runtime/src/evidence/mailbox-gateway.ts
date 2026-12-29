// The mailbox challenge for a Home that runs OUTSIDE this Cloudflare account and so cannot hold a service binding.
//
// One token, the Home's own, and three questions: start, check and bind. `useReceipt` (the issuance side's) is not
// offered, so a leaked token can never spend a receipt. The challenge Worker behind this one stays without a public
// address and keeps the mail binding, the commitment key and the receipt signer. This Worker holds none of them.
//
// Never log the address, the code, the receipt or the request body.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { MailboxChallengeService } from '@ap-home/shared/mailbox-receipt';

export type MailboxGatewayTarget = Pick<MailboxChallengeService, 'start' | 'check' | 'bind'>;
const FIELDS = { start: ['address', 'audience'], check: ['address', 'agent', 'audience', 'code'], bind: ['address', 'agent', 'audience', 'confirmation'] } as const;
const MAX_BODY = 4096;
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export function mailboxGateway(deps: { target: MailboxGatewayTarget; tokenSha256: string }): (request: Request) => Promise<Response> {
  if (!/^[0-9a-f]{64}$/.test(deps.tokenSha256)) throw new Error('the mailbox gateway needs the digest of its caller\'s token');
  const expected = Buffer.from(deps.tokenSha256, 'hex');
  return async (request) => {
    const url = new URL(request.url);
    const act = /^\/v1\/mailbox\/(start|check|bind)$/.exec(url.pathname)?.[1] as keyof typeof FIELDS | undefined;
    if (!act || url.search || request.method !== 'POST') return json(404, { error: 'not_found' });
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
    if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), expected)) return json(401, { error: 'unauthorized' });
    if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY) return json(413, { error: 'too_large' });
    let body: Record<string, unknown>;
    try {
      const text = await request.text();
      if (text.length > MAX_BODY) return json(413, { error: 'too_large' });
      body = JSON.parse(text) as Record<string, unknown>;
    } catch { return json(400, { error: 'invalid_request' }); }
    const names = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).sort() : [];
    if (names.join() !== FIELDS[act].join() || names.some((n) => typeof body[n] !== 'string' && !(act === 'check' && n === 'agent' && body[n] === null)))
      return json(400, { error: 'invalid_request' });
    try { return json(200, await (deps.target[act] as (input: unknown) => Promise<unknown>)(body)); }
    catch { return json(502, { error: 'challenge_unavailable' }); }
  };
}
