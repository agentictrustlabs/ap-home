import { importJwks } from '@agenticprimitives/connect';
import { verifySession } from './home-session';
import { getServer, ownIssuer, type FnContext } from './server-broker';

export async function connectorSession(env: FnContext['env'], request: Request): Promise<{ person: string; token: string } | null> {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const { jwks } = await getServer(env);
  const keys = await importJwks(jwks);
  const v = await verifySession(token, { keys, expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
  if (!v.ok) return null;
  const person = v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0]?.toLowerCase() ?? null;
  return person ? { person, token } : null;
}
