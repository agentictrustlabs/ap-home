// A HOME SESSION FOR A SCRIPT — the runtime asks every sponsored or relayed call and every grant store for the Home
// session of someone who may act for the account (spec 448 §0; audit 2026-12-02 H-16, P3-6): the account itself, a
// session whose credential custodies it on chain, or a verified steward. A script gets one the way a person does.
//
//   personaSession(home, handle, as?)   a demo persona on a development estate: /connect/demo-signin (`as` = an agent the
//                                       persona's key custodies on chain, or omitted for the persona itself)
//   keySession(home, name, key)         an operator holding a CUSTODIAN key of a named agent (the town clerk for
//                                       naming.svc, a service's operator key): SIWE at /connect/with-name, so the session's
//                                       subject is that agent and its credential is that key — nothing the runtime is asked
//                                       to believe beyond the signature and the chain.
//   sessionFromFile(path)               a real steward's own session, copied from her signed-in Home.
import { readFileSync } from 'node:fs';
import type { PrivateKeyAccount } from 'viem/accounts';

const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t) as Record<string, any>; } catch { return { _raw: t.slice(0, 200), _status: r.status } as Record<string, any>; } };
/** The broker audience the runtime verifies (`DEMO_SSO_AUD`). */
export const HOME_SESSION_AUD = process.env.HOME_SESSION_AUD?.trim() || 'demo-sso';

export async function personaSession(home: string, handle: string, as?: string): Promise<string> {
  const si = await j(await fetch(`${home}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-web', ...(as ? { as } : {}) }) }));
  if (typeof si.homeSession !== 'string') throw new Error(`demo-signin for ${handle}${as ? ` as ${as}` : ''} was refused: ${si.error ?? si._raw ?? JSON.stringify(si).slice(0, 160)}`);
  return si.homeSession;
}

export async function keySession(home: string, name: string, key: PrivateKeyAccount): Promise<string> {
  const { createSiweMessage } = await import('viem/siwe');
  const url = new URL(home);
  const nonce = (await j(await fetch(`${home}/connect/nonce`))).nonce as string | undefined;
  if (!nonce) throw new Error(`${home} issued no SIWE nonce`);
  const chainId = Number(process.env.CHAIN_ID ?? process.env.NEXT_PUBLIC_CHAIN_ID ?? '0');
  if (!chainId) throw new Error('set CHAIN_ID (the estate chain) — a SIWE message names its chain, and there is no default');
  const message = createSiweMessage({ domain: url.host, address: key.address, uri: url.origin, version: '1', chainId, nonce, statement: `Operate ${name}` });
  const signature = await key.signMessage({ message });
  const out = await j(await fetch(`${home}/connect/with-name`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, kind: 'siwe-eoa', aud: HOME_SESSION_AUD, message, signature }) }));
  if (out.status !== 'issued' || typeof out.token !== 'string') throw new Error(`${name}: the Home issued no session for ${key.address} (${out.error ?? out._raw ?? 'refused'})`);
  return out.token;
}

export function sessionFromFile(path: string): string {
  const token = readFileSync(path, 'utf8').trim();
  const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { exp?: number };
  if (claims.exp && claims.exp * 1000 < Date.now()) throw new Error(`the session in ${path} has expired: sign in again and copy a fresh one`);
  return token;
}
