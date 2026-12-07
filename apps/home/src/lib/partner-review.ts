// The only operation that can resume a Google sign-in from a partner portal is a
// named organization review for the account that portal is already using.
import { clientAllowsRedirect, clientAllowsTemplate, getClient } from './oidc-clients';

const fields = new Set(['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'nonce', 'code_challenge',
  'code_challenge_method', 'agent_name', 'delegate', 'delegation_template', 'org_base', 'org_purpose', 'member', 'prompt']);

export function partnerReviewRequest(search: string) {
  if (search.length > 4096 || !search.startsWith('?')) return null;
  const q = new URLSearchParams(search);
  const client = getClient(q.get('client_id') ?? '');
  const member = q.get('member') ?? '';
  const redirect = q.get('redirect_uri') ?? '';
  const name = q.get('org_base')?.trim();
  if (!client?.partnerProgram || !clientAllowsRedirect(client, redirect) || !clientAllowsTemplate(client, 'org-create') ||
      q.get('delegation_template') !== 'org-create' || q.get('org_purpose') !== client.partnerProgram.purpose ||
      q.get('scope') !== 'openid agent' || q.get('prompt') !== 'consent' || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' ||
      !/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') ?? '') || !q.get('state') ||
      !/^0x[0-9a-f]{40}$/i.test(member) || !name || name.length > 100 || q.get('agent_name') ||
      q.get('delegate')?.toLowerCase() !== client.delegate.toLowerCase()) return null;
  for (const key of q.keys()) if (!fields.has(key) || q.getAll(key).length !== 1) return null;
  return { member: member.toLowerCase(), portalOrigin: new URL(redirect).origin, state: q.get('state')! };
}

/** Google can select the right account in a browser signed into several, using its own
 * subject from the last local Home session. This is only a provider hint. The callback
 * independently verifies Google's proof and the Home address before issuing anything. */
export function googleSubjectHint(token: string | undefined, member: string): string | null | undefined {
  try {
    const part = token?.split('.')[1];
    if (!part) return;
    const payload = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    if (payload.sub?.split(':').pop()?.toLowerCase() !== member || !payload.principal?.kind) return;
    if (payload.principal.kind !== 'oidc') return null;
    return /^(?:https:\/\/)?accounts\.google\.com#([0-9]{1,255})$/.exec(payload.principal.id)?.[1] ?? null;
  } catch { return; }
}
