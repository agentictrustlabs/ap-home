// Spec 470. Read the original owner's archive after deployment. No session
// conversion, target specified in the body or delegation is accepted.
import { importJwks } from '@agenticprimitives/connect';
import { custodyMutationRefusal } from '@ap-home/shared/custody-change';
import { addr, checkedPrivateArchiveReply, privateRecordRead } from '@ap-home/shared/private-agent';
import { CHAIN_ID, CONTRACTS } from '../../src/lib/chain';
import { principalIsDemo } from './demo-provenance';
import { verifySession } from './home-session';
import { isAllowedIssuerHost, resolveOrigin } from './origin';
import { readPrivateJson } from './private-agent';
import { getServer, type FnContext } from './server-broker';
import { sessionCredential } from './session-custody';
import { sessionEnded } from './signout-time';

const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
export const archiveRefused = () => Response.json({ error: 'private_archive_unavailable' }, { status: 403, headers });

export async function privateArchive({ request, env }: FnContext): Promise<Response> {
  try {
    const gate = env.PRIVATE_AGENT_GATE;
    const url = new URL(request.url);
    const iss = resolveOrigin(request, env);
    const aud = env.DEMO_SSO_AUD ?? 'demo-sso';
    const site = request.headers.get('sec-fetch-site');
    if (request.method !== 'POST' || url.search || url.protocol !== 'https:' || !aud ||
        !isAllowedIssuerHost(url.host, env) || iss !== url.origin || request.headers.get('origin') !== iss ||
        (site !== null && site !== 'same-origin') || typeof gate?.archive !== 'function' ||
        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '')) return archiveRefused();

    const agent = addr.parse(request.headers.get('x-home-agent'));
    const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token || token.length > 8192) return archiveRefused();
    const command = privateRecordRead.parse((await readPrivateJson(request, 1024)).value);
    const keys = await importJwks((await getServer(env)).jwks);
    const v = await verifySession(token, { keys, expectedAud: aud, expectedIss: iss }, env.AUTH_CODES);
    if (!v.ok) return archiveRefused();
    const s = v.session;
    if (s.iss !== iss || s.sub !== 'eip155:' + CHAIN_ID + ':' + agent ||
        s.principal?.role !== 'custody-grade' || s.principal.assurance !== 'onchain-confirmed' ||
        s.assurance !== 'onchain-confirmed' || principalIsDemo(env, s.principal) ||
        !Number.isSafeInteger(s.iat) || !Number.isSafeInteger(s.exp) ||
        s.iat * 1000 > Date.now() || s.exp * 1000 <= Date.now()) return archiveRefused();

    // Resolve the credential from the signed session alone, including the
    // account-specific KMS subject for a custody-grade email sign-in.
    const credential = await sessionCredential(env, s, token, iss);
    if (!credential || await custodyMutationRefusal({
      account: agent, chainId: CHAIN_ID, entryPoint: CONTRACTS.entryPoint,
      rpcUrl: env.RPC_URL || process.env.NEXT_PUBLIC_RPC_URL,
      ...(credential.kind === 'passkey' ? { passkeyDigest: credential.digest } : { custodian: credential.address }),
    })) return archiveRefused();
    const answer = checkedPrivateArchiveReply(command, await gate.archive({ iss, chainId: CHAIN_ID, agent, command }));
    if (!answer || await sessionEnded(env.AUTH_CODES, s.sub, s.iat) || s.exp * 1000 <= Date.now()) return archiveRefused();
    return Response.json(answer, { headers });
  } catch { return archiveRefused(); }
}
