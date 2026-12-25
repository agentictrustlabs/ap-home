// Dynamic issuance (a newly paid reader or a fresh approval) needs the
// issuer's own decision. Only the authority contacts that operator. A reply
// is untrusted until the AP verifier checks the exact signed wire on chain.
import { z } from 'zod';
import type { Hex } from 'viem';
import { privateCredentialJson } from '../private-credential-service.js';
import type { issueIntent } from './authority.js';

const origin = z.url({ protocol: /^https$/ }).refine(v => new URL(v).origin === v);
export const grantSource = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('directory') }),
  z.strictObject({ source: z.literal('issuer'), origin }),
]);

/** `send` is how this process reaches the approver: the network by default, a private service binding in a Worker
 *  (`(url, init) => env.ESTATE_APPROVER.fetch(new Request(url, init))`). One or the other, chosen by the installation. */
export async function issuerGrant(url: string, token: string, id: Hex, intent: ReturnType<typeof issueIntent>,
  send: (url: string, init: RequestInit) => Promise<Response> = (target, init) => fetch(target, init)) {
  if (!/^[\w-]{43,256}$/.test(token)) throw Error('issuer_grant_denied');
  const estate = intent.request.kind === 'estate-membership';
  const response = await send(origin.parse(url) + '/v1/credential-issue-grants', {
    // The estate approver reads the chain, the issuer vault and the accreditation service, and signs once.
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(estate ? 9_000 : 4_000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ id, intent }),
  });
  if (response.status !== 200 || response.redirected) throw Error('issuer_grant_denied');
  const reply = z.strictObject({ id: z.literal(id), wire: z.object({}).passthrough() });
  if (estate) {
    // The per-credential child, the standing wire it descends from, and what the approver read.
    const { wire, standing, approval } = reply.extend({ standing: z.object({}).passthrough(), approval: z.unknown() })
      .parse(await privateCredentialJson(response, 96 * 1024));
    return { wire, standing, approval };
  }
  return reply.parse(await response.json()).wire;
}
