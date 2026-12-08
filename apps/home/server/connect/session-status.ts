import { importJwks } from '@agenticprimitives/connect';
import { verifyIdTokenForRelyingClient } from '../_lib/person-bearer';
import { getServer, ownIssuer, type FnContext } from '../_lib/server-broker';

// A relying server can check the ID token it already holds. Never accept a bare person address.
export async function onRequestPost({ request, env }: FnContext) {
  const headers = { 'cache-control': 'no-store' };
  const bearer = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!bearer) return Response.json({ active: false }, { status: 401, headers });
  try {
    const { jwks } = await getServer(env);
    const person = await verifyIdTokenForRelyingClient(env, bearer, await importJwks(jwks), ownIssuer(request, env));
    return Response.json({ active: !!person }, { status: person ? 200 : 401, headers });
  } catch {
    return Response.json({ error: 'Session status is temporarily unavailable.' }, { status: 503, headers });
  }
}
