import { makeEnv } from '../../_lib/env';
import { privateAgentAction } from '../../../server/_lib/private-agent';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const unavailable = () => Response.json({ error: 'private_sign_in_unavailable' }, { status: 503, headers });

export function POST(request: Request) {
  try { return privateAgentAction({ request, env: makeEnv() }); }
  catch { return unavailable(); }
}

// An outage must not invite a fallback to ordinary sign-in.
export function GET() {
  try {
    const gate = makeEnv().PRIVATE_AGENT_GATE;
    if (gate === undefined) return Response.json({ enabled: false }, { headers });
    if (typeof gate.open !== 'function' || typeof gate.state !== 'function' || typeof gate.act !== 'function')
      return unavailable();
    return Response.json({ enabled: true }, { headers });
  } catch { return unavailable(); }
}
