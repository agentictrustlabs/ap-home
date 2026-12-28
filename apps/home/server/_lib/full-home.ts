// An explicit setup attestation belongs to one credential challenge, one
// enrolled account and one currently active, private cookie. It is never a
// browser capability or a substitute for the credential proof.
import { reply, sessionParts, summary, type PrivateAgentLogin, type PrivateMethod } from '@ap-home/shared/private-agent';
import { sha256, stringToHex } from 'viem';
import { CHAIN_ID } from '../../src/lib/chain';
import { SETUP_HEADER, SETUP_INTENT } from '../../src/lib/private-sign-in';
import type { FnContext } from './server-broker';

export const setupRequested = (r: Request) => r.headers.has(SETUP_HEADER);
type Scope = { iss: string; aud: string };
const now = () => Math.floor(Date.now()/1000);
const fresh = (expires: number) => expires > now() && expires <= now()+900;
const reject = (): never => { throw Error('full_home_setup_unavailable'); };

function session(ctx: FnContext, iss: string) {
  const { request } = ctx;
  const prefix = '__Host-ap-private=';
  const cookies = (request.headers.get('cookie') ?? '').split(';').map(c=>c.trim()).filter(c=>c.startsWith(prefix));
  if (cookies.length !== 1 || new URL(request.url).search || request.headers.get(SETUP_HEADER) !== SETUP_INTENT ||
      request.headers.has('authorization') || request.headers.has('x-home-return')) return reject();
  const [agent, session] = sessionParts.parse(cookies[0]!.slice(prefix.length).split('.'));
  if (request.headers.get('x-home-agent') !== agent) return reject();
  return { agent, session, iss, chainId: CHAIN_ID };
}

/** Only called after the private sign-in scope checks the exact origin and audience. */
export async function setupBinding(ctx: FnContext, method: PrivateMethod, challenge: string, scope: Scope) {
  if (!setupRequested(ctx.request)) return undefined;
  const gate = ctx.env.PRIVATE_AGENT_GATE;
  const active = session(ctx, scope.iss);
  const view = reply.parse(await gate?.act({ ...active, command:{action:'summary'} }));
  if (view.action !== 'summary' || view.agent !== active.agent || view.method !== method ||
      view.chainId !== CHAIN_ID || !fresh(view.expires)) return reject();
  return sha256(stringToHex(JSON.stringify([SETUP_INTENT, active, method, scope.aud, challenge])));
}

/** The gate checks the new proof against its immutable enrollment. Discard
 * the proof-only session immediately. Ordinary account setup uses a separate
 * custody credential or the device owner's own transaction signature. */
export async function proveSetup(ctx: FnContext, login: PrivateAgentLogin) {
  const gate = ctx.env.PRIVATE_AGENT_GATE;
  const active = session(ctx, login.iss);
  if (!gate || login.agent !== active.agent || login.chainId !== CHAIN_ID ||
      await gate.state({ iss: login.iss, chainId: CHAIN_ID, agent: login.agent }) !== 'reserved') return reject();
  const proof = summary.parse(await gate.open(login));
  if (proof.agent !== login.agent || proof.method !== login.proof.kind || proof.session === active.session ||
      !fresh(proof.expires)) return reject();
  const closed = await gate.act({ ...active, session: proof.session, command: { action:'logout' } });
  if (closed?.action !== 'logout' || Object.keys(closed).length !== 1) return reject();
  const current = reply.parse(await gate.act({ ...active, command:{action:'summary'} }));
  if (current.action !== 'summary' || current.agent !== login.agent || current.method !== proof.method ||
      current.chainId !== CHAIN_ID || !fresh(current.expires)) return reject();
}

export async function deviceSetup(ctx: FnContext, login: PrivateAgentLogin) {
  await proveSetup(ctx, login);
  return Response.json({ status:'setup', agent:login.agent, method:login.proof.kind },
    { headers:{'cache-control':'no-store'} });
}
