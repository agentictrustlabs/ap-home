import { sessionEnded } from './signout-time';
import { currentPasskey } from './session-custody';
import type { Env } from './server-broker';
import { demoSubjectAllowed } from './demo-subject';
// ONE PLACE WHERE A BEARER IS VERIFIED AS A SESSION (spec 445 §8).
//
// `verifyAgentSession` checks signature, issuer, audience and time. An id_token this Home minted passes all four, so
// an endpoint that verifies under the Home's own audience would take an app's id_token for a Home session if one were
// ever issued under that audience. The registry now refuses that audience as an app id (`isHomeAudience`); this is the
// second lock, and it sits here so every endpoint has it rather than the three that checked by hand: under the Home's
// audience, only a token that names the credential behind it is a session.
//
// Spec 448 §D. Check demo eligibility again for every audience. An endpoint
// accepting a relying client still decides whether that client can use the route.
import { verifyAgentSession, type VerifyOpts, type VerifyResult } from '@agenticprimitives/connect';
import { isHomeAudience } from './oidc-registry';

export async function verifySession(token: string, opts: VerifyOpts, env: Env): Promise<VerifyResult> {
  const v = await verifyAgentSession(token, {
    ...opts,
    isRevoked: async (s) => await sessionEnded(env.AUTH_CODES, s.sub, s.iat) || !!(await opts.isRevoked?.(s)),
  });
  if (v.ok && (isHomeAudience(opts.expectedAud) || opts.expectedAud === env.DEMO_SSO_AUD) && !v.session.principal?.kind) return { ok: false, reason: 'not_a_home_session' };
  if (v.ok && !(await demoSubjectAllowed(env, v.session, 'session'))) return { ok: false, reason: 'demo_access_denied' };
  if (v.ok && v.session.principal?.kind === 'passkey' && !await currentPasskey(env, v.session.sub, v.session.principal.id)) {
    return { ok: false, reason: 'passkey_not_current' };
  }
  return v;
}
