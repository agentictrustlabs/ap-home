import { sessionParts } from '@ap-home/shared/private-agent';
import { workspaceMember, workspaceQuery, workspaceReply } from '@ap-home/shared/workspace-session';
import { buildVaultRecordScopeCaveat, decodeTimestampTerms, encodeValueTerms, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import type { Hex } from 'viem';
import { CHAIN_ID, CONTRACTS } from '../../src/lib/chain';
import { VAULT_SERVER_ID } from '../../src/lib/domain';
import { isAllowedIssuerHost, resolveOrigin } from '../_lib/origin';
import { privateScope } from '../_lib/private-sign-in';
import type { FnContext } from '../_lib/server-broker';

const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
export const refused = () => Response.json({ error: 'workspace_session_unavailable' }, { status: 403, headers });
const answer = (body: object) => Response.json(body, { headers });
const cookie = '__Host-ap-private=';

// Never export a broader authorization via the membership projection, even if a
// poisoned relationship row contains a valid signature for some other purpose.
function profileRead(wire: ReturnType<typeof workspaceMember.parse>['membershipDelegation'], resource: string) {
  const scope = buildVaultRecordScopeCaveat([{ server: VAULT_SERVER_ID, resources: [resource], ops: ['read'] }]);
  const terms = (address: string) => wire.caveats.find(c => c.enforcer === address.toLowerCase())?.terms.toLowerCase();
  const time = terms(CONTRACTS.timestampEnforcer);
  if (wire.authority.toLowerCase() !== ROOT_AUTHORITY || !time || time.length !== 130 ||
      terms(scope.enforcer) !== scope.terms.toLowerCase() || terms(CONTRACTS.valueEnforcer) !== encodeValueTerms(0n))
    return false;
  const { validAfter, validUntil } = decodeTimestampTerms(time as Hex);
  const now = BigInt(Math.floor(Date.now() / 1000));
  return validAfter <= now && now < validUntil;
}

// A cookie can only review, approve or withdraw. Server callers redeem a short-lived
// one-use code or present their own restricted session. Never combine credentials.
export async function workspaceSession(ctx: Pick<FnContext, 'request' | 'env'>) {
  try {
    const { request, env } = ctx;
    const url = new URL(request.url), h = request.headers, gate = env.PRIVATE_AGENT_GATE;
    const op = /^\/connect\/workspace-session\/(list|review|approve|withdraw|token|status|related-orgs)$/.exec(url.pathname)?.[1];
    if (!op || !gate?.workspace || request.method !== 'POST' || url.search || url.protocol !== 'https:' ||
        !isAllowedIssuerHost(url.host, env) || resolveOrigin(request, env) !== url.origin ||
        h.get('content-type')?.split(';')[0] !== 'application/json' || h.has('authorization')) return refused();
    let browser;
    if (op === 'list' || op === 'review' || op === 'approve' || op === 'withdraw') {
      if (!privateScope(ctx)) return refused();
      const values = (h.get('cookie') ?? '').split(';').map(v => v.trim()).filter(v => v.startsWith(cookie));
      if (values.length !== 1) return refused();
      const [agent, session] = sessionParts.parse(values[0]!.slice(cookie.length).split('.'));
      if (h.has('x-home-agent') && h.get('x-home-agent') !== agent) return refused();
      browser = { agent, session };
    } else if (['cookie', 'origin', 'x-home-private', 'x-home-agent', 'sec-fetch-site'].some(k => h.has(k))) {
      return refused();
    }

    const raw = await request.text();
    if (raw.length > 4096) return refused();
    const body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        'agent' in body || 'session' in body || 'op' in body) return refused();
    const query = workspaceQuery.parse({ iss: url.origin, chainId: CHAIN_ID, command: { op, ...browser, ...body } });
    const result = workspaceReply.parse(await gate.workspace(query));
    switch (op) {
      case 'list': return 'grants' in result && result.owner === browser?.agent ? answer(result) : refused();
      case 'review': return 'review' in result && result.owner === browser?.agent ? answer(result) : refused();
      case 'approve': {
        if (!('redirect' in result) || query.command.op !== 'approve') return refused();
        const target = new URL(result.redirect), { request: r } = query.command;
        return target.origin + target.pathname === r.redirect_uri && !target.hash && !target.username && !target.password &&
          target.searchParams.size === 2 && target.searchParams.get('state') === r.state &&
          /^0x[0-9a-f]{64}$/.test(target.searchParams.get('code') ?? '') ? answer(result) : refused();
      }
      case 'withdraw': return 'withdrawn' in result ? answer(result) : refused();
      case 'token':
      case 'status':
        return 'active' in result && result.issuer === url.origin && result.chainId === CHAIN_ID &&
          ('sessionToken' in result) === (op === 'token') ? answer(result) : refused();
      case 'related-orgs': {
        if (!('session' in result) || !('governor' in result)) return refused();
        const { owner, governor } = result;
        let row = result.member;
        if (!row) {
          const related = await env.AUTH_CODES.get('related:' + owner + ':' + governor);
          if (!related) return refused();
          row = workspaceMember.parse(JSON.parse(related));
        }
        const { memberAccessDelegation: access, membershipDelegation: consent } = row;
        if (row.orgAgent !== governor || access.delegator !== governor || access.delegate !== owner ||
            consent.delegate !== governor || consent.delegator !== owner ||
            !profileRead(access, 'vault:org.profile') || !profileRead(consent, 'vault:member.profile:' + governor)) return refused();
        // The row locates evidence only. The receiver validates both grants at the
        // pinned block, including scope, expiry, revocation and the 6492 wrapper.
        if (result.member) return answer({ orgs: [row] });
        const live = workspaceReply.parse(await gate.workspace(query));
        return 'session' in live && 'governor' in live && !live.member && live.session === result.session &&
          live.governor === governor && live.owner === owner ? answer({ orgs: [row] }) : refused();
      }
      default: return refused();
    }
  } catch { return refused(); }
}
