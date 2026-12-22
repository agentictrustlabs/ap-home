// WHICH CREDENTIAL IS THIS SESSION? — and does it custody a given account on chain?
//
// A Home session names the credential that proved it (`principal`): a wallet session its EOA (proved by SIWE), a
// passkey session its credentialIdDigest (proved by a WebAuthn assertion over a single-use challenge), a custody-grade
// OIDC/email/phone session its subject, whose custodian is the key service's per-subject key C_sub — derived only by
// the runtime's `/custody/oidc/custodian` from that same session. So "does this session custody X?" has exactly one
// answer: the session's own credential against X's custodians on chain (`isCustodian` / `hasPasskey`). A credential a
// request body names is never that answer: custodians are public, so naming one proves nothing (spec 448 rule 1).
import { createPublicClient, http, type Address, type Hex } from 'viem';
import type { AgentSession } from '@agenticprimitives/types';
import { CHAIN_ID, DEFAULT_RPC_URL } from '../../src/lib/chain';

export type SessionCredential = { kind: 'eoa'; address: Address } | { kind: 'passkey'; digest: Hex };

const CUSTODY_ABI = [
  { type: 'function', name: 'isCustodian', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'hasPasskey', stateMutability: 'view', inputs: [{ name: 'credentialIdDigest', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
] as const;

export interface SessionCustodyEnv { RPC_URL?: string; A2A_CUSTODY_URL?: string }

/** The custody credential behind a verified Home session, or null when it has none this Home can name (a login-grade
 *  email/phone session, a malformed principal, or the key service unreachable — each a refusal, never a guess).
 *  `origin` is this Home's own origin, the one the runtime's CSRF gate admits. */
export async function sessionCredential(
  env: SessionCustodyEnv,
  session: Pick<AgentSession, 'principal'>,
  token: string,
  origin: string,
  fetchFn: typeof fetch = fetch,
): Promise<SessionCredential | null> {
  const p = session.principal;
  if (!p || p.role !== 'custody-grade') return null;
  if (p.kind === 'siwe-eoa') return /^0x[0-9a-fA-F]{40}$/.test(p.id) ? { kind: 'eoa', address: p.id as Address } : null;
  if (p.kind === 'passkey') return /^0x[0-9a-fA-F]{64}$/.test(p.id) ? { kind: 'passkey', digest: p.id as Hex } : null;
  if (p.kind !== 'oidc') return null;
  const a2a = env.A2A_CUSTODY_URL?.trim().replace(/\/$/, '');
  if (!a2a) return null;
  try {
    const csrfRes = await fetchFn(`${a2a}/auth/csrf`, { headers: { origin } });
    const csrf = (await csrfRes.json().catch(() => ({}))) as { token?: string };
    if (!csrf.token) return null;
    const r = await fetchFn(`${a2a}/custody/oidc/custodian`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': csrf.token, cookie: (csrfRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '' },
      body: JSON.stringify({ session: token }),
    });
    const b = (await r.json().catch(() => ({}))) as { ok?: boolean; custodian?: string };
    return r.ok && b.ok && /^0x[0-9a-fA-F]{40}$/.test(b.custodian ?? '') ? { kind: 'eoa', address: b.custodian as Address } : null;
  } catch {
    return null;
  }
}

/** Does `cred` custody `account` on chain? An unreadable chain is "no". */
export async function credentialCustodies(env: SessionCustodyEnv, account: Address, cred: SessionCredential): Promise<boolean> {
  const pc = createPublicClient({ transport: http(env.RPC_URL || DEFAULT_RPC_URL) });
  try {
    if (cred.kind === 'passkey' && await pc.getChainId() !== CHAIN_ID) return false;
    return cred.kind === 'eoa'
      ? (await pc.readContract({ address: account, abi: CUSTODY_ABI, functionName: 'isCustodian', args: [cred.address] })) === true
      : (await pc.readContract({ address: account, abi: CUSTODY_ABI, functionName: 'hasPasskey', args: [cred.digest] })) === true;
  } catch {
    return false;
  }
}

/** A passkey login, including remembered consent, expires with that exact credential. */
export async function currentPasskey(env: SessionCustodyEnv, sub: string, digest?: string): Promise<boolean> {
  const match = /^eip155:(\d+):(0x[0-9a-fA-F]{40})$/.exec(sub);
  if (!match || match[1] !== String(CHAIN_ID) || typeof digest !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(digest)) return false;
  return credentialCustodies(env, match[2] as Address, { kind: 'passkey', digest: digest as Hex });
}

/** The session's own credential custodies `account` — the single custody test the Home's routes ask. */
export async function sessionCustodies(
  env: SessionCustodyEnv,
  session: Pick<AgentSession, 'principal'>,
  token: string,
  origin: string,
  account: Address,
  deps: { fetchFn?: typeof fetch; custodies?: typeof credentialCustodies } = {},
): Promise<boolean> {
  const cred = await sessionCredential(env, session, token, origin, deps.fetchFn);
  if (!cred) return false;
  return (deps.custodies ?? credentialCustodies)(env, account, cred);
}

/**
 * MAY THIS SESSION ACT FOR `account`? — the runtime's one predicate (`mayActFor`, `apps/agent-runtime/src/stands-for.ts`:
 * the account itself, a credential that custodies it on chain, or a verified steward), asked of the runtime at
 * `/session/may-act-for` rather than re-implemented here, because stewardship is read from the person's own records
 * through her agent. CUSTODY GRADE ONLY: a login-grade session is answered "no" by the runtime. Anything but an explicit
 * yes — unconfigured, unreachable, refused — is "no" (spec 448 rule 1; ADR-0013).
 */
export async function sessionMayActFor(
  env: SessionCustodyEnv,
  token: string,
  origin: string,
  account: Address,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  const a2a = env.A2A_CUSTODY_URL?.trim().replace(/\/$/, '');
  if (!a2a || !token || !/^0x[0-9a-fA-F]{40}$/.test(account)) return false;
  try {
    const csrfRes = await fetchFn(`${a2a}/auth/csrf`, { headers: { origin } });
    const csrf = (await csrfRes.json().catch(() => ({}))) as { token?: string };
    if (!csrf.token) return false;
    const r = await fetchFn(`${a2a}/session/may-act-for`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': csrf.token, cookie: (csrfRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '' },
      body: JSON.stringify({ session: token, account: account.toLowerCase() }),
    });
    const b = (await r.json().catch(() => ({}))) as { ok?: boolean; may?: boolean };
    return r.ok && b.ok === true && b.may === true;
  } catch {
    return false;
  }
}
