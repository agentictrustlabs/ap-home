// Only public presentation flags cross the server component boundary.
// This never authenticates the visitor or queries the account service.
import { personalGoogleConfigured } from '../../server/oidc/google/personal';
import { isAllowedIssuerHost } from '../../server/_lib/origin';
import type { Env } from '../../server/_lib/server-broker';
import { makeEnv } from './env';

export function signInOptions(request: Request, env: Env) {
  const gate = env.PRIVATE_AGENT_GATE;
  if (gate === undefined) return { enabled: false as const };
  if (typeof gate.open !== 'function' || typeof gate.state !== 'function' || typeof gate.act !== 'function')
    throw Error('private_sign_in_unavailable');
  const google = process.env.NEXT_PUBLIC_ACCOUNT_FIRST_HOME === '1' && personalGoogleConfigured({ request, env });
  return { enabled: true as const, google };
}

// Compute the same answer during the existing dynamic render. Unknown hosts,
// aliases and incomplete bindings leave discovery to the usual no-store GET.
export function initialSignInOptions(headers: Pick<Headers, 'get'>) {
  try {
    const origin = process.env.NEXT_PUBLIC_HOME_ORIGIN;
    if (!origin || !origin.startsWith('https://') || new URL(origin).origin !== origin ||
        'https://' + headers.get('host') !== origin || (headers.get('x-forwarded-proto') ?? 'https') !== 'https')
      return undefined;
    const env = makeEnv();
    if (!isAllowedIssuerHost(new URL(origin).host, env)) return undefined;
    const result = signInOptions(new Request(origin + '/connect/private-agent'), env);
    return result.enabled ? result : undefined;
  } catch { return undefined; }
}
