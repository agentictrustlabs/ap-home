// POST only. A locator can describe the authenticated agent only. It has a
// different JWS type and no session claims and confers no authority.
import { CompactSign } from 'jose';
import { importJwks } from '@agenticprimitives/connect';
import { getServer, ownIssuer, type FnContext } from '../_lib/server-broker';
import { verifySession } from '../_lib/home-session';
import { LOCATOR_TYPE, LOCATOR_LIFETIME, isHomeAgent, validPin, type HomePin, type HomeLocator } from '../../src/lib/home-locator';
import { OWNER_CHOOSES_HOME_ROUTE } from '../../src/lib/home-routing';
import { CHAIN_ID } from '../../src/lib/chain';
import { ESTATE_NAME, HOME_ORIGIN } from '../../src/lib/domain';

export function makeHomeLocator(pin: HomePin, enabled: boolean) {
  return async ({ request, env }: FnContext): Promise<Response> => {
    const reply = (status: number, locator?: string) => Response.json(locator ? { locator } : {}, {
      status, headers: { 'cache-control': 'private, no-store' },
    });
    if (!enabled || !validPin(pin) || new URL(request.url).origin !== pin.home) return reply(404);
    if (request.method !== 'POST' || request.headers.get('origin') !== pin.home) return reply(400);
    // A Node adapter may expose an empty stream on a bodyless POST. Accept
    // that shape, but never buffer arbitrary data or accept a selector.
    if (request.body) {
      const reader = request.body.getReader();
      try {
        if (!(await reader.read()).done) return reply(400);
      } catch { return reply(400); } finally { reader.releaseLock(); }
    }
    const token = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token) return reply(401);
    try {
      const { signer, jwks } = await getServer(env);
      const v = await verifySession(token, { keys: await importJwks(jwks), expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso',
        expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
      if (!v.ok) return reply(401);
      const agent = v.session.sub.toLowerCase();
      if (!isHomeAgent(agent, pin.chainId)) return reply(401);
      const issued = Math.floor(Date.now() / 1000);
      const data: HomeLocator = { ...pin, agent, issued, expires: issued + LOCATOR_LIFETIME };
      const locator = await new CompactSign(new TextEncoder().encode(JSON.stringify(data)))
        .setProtectedHeader({ alg: signer.alg, kid: signer.kid, typ: LOCATOR_TYPE }).sign(signer.privateKey);
      return reply(200, locator);
    } catch { return reply(503); }
  };
}
export const onRequestPost = makeHomeLocator({ home: HOME_ORIGIN, estate: ESTATE_NAME, chainId: CHAIN_ID }, OWNER_CHOOSES_HOME_ROUTE);
