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

export async function issuerGrant(url: string, token: string, id: Hex, intent: ReturnType<typeof issueIntent>) {
  if (!/^[\w-]{43,256}$/.test(token)) throw Error('issuer_grant_denied');
  const response = await fetch(origin.parse(url) + '/v1/credential-issue-grants', {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4_000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ id, intent }),
  });
  if (response.status !== 200 || response.redirected) throw Error('issuer_grant_denied');
  const reply = z.strictObject({ id: z.literal(id), wire: z.object({}).passthrough() });
  if (intent.request.kind === 'estate-membership') {
    const { wire, approval } = reply.extend({ approval: z.unknown() }).parse(await privateCredentialJson(response, 96 * 1024));
    return { wire, approval };
  }
  return reply.parse(await response.json()).wire;
}
