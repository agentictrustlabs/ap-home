// Spec 470 T25. Use Home's real code issuance, OTP check, restricted-cookie
// ceremony and session summary in-process. Inject only local dependencies.
import { vi } from 'vitest';
import { addr, reply, type PrivateAgentGate } from '@ap-home/shared/private-agent';
import type { Hex } from 'viem';

type Resolve = (hash: string) => Promise<Hex>;
type Mail = { to: string; code: string };
vi.mock('../../home/src/lib/chain', () => ({ CHAIN_ID: 31337, PERMISSIONLESS_SUBREGISTRIES: {}, CONTRACTS: {} }));
vi.mock('../../home/server/_lib/email-sender', () => ({
  emailSendingEnabled: () => true,
  otpEmail: (to: string, code: string) => ({ to, code }),
  sendEmail: async (env: { deliver(mail: Mail): void }, message: Mail) => {
    env.deliver(message);
    return { ok: true };
  },
}));
vi.mock('../../home/server/_lib/kms-resolve', () => ({
  resolveKmsAgent: async (env: { resolve: Resolve }, iss: string, hash: string, rotation: number) => {
    if (iss !== 'email' || rotation !== 0 || !/^[a-f0-9]{64}$/.test(hash)) throw Error('unexpected_email_subject');
    return { ok: true, agentId: 'eip155:31337:' + (await env.resolve(hash)).toLowerCase() };
  },
}));

const home = 'https://home.example';
type Handler = (ctx: { request: Request; env: unknown }) => Promise<Response>;
const load = (file: string): Promise<Record<string, Handler>> =>
  import(/* @vite-ignore */ new URL('../../home/server/' + file + '.ts', import.meta.url).href);

export async function openEmailHome({ gate, resolve, ordinal }: {
  gate: PrivateAgentGate; resolve: Resolve; ordinal: number;
}): Promise<{ agent: Hex; elapsedMs: number }> {
  const [{ onRequestPost: start }, { onRequestPost: verify }, { privateAgentAction }] = await Promise.all([
    load('connect/email-start'), load('connect/email-verify'), load('_lib/private-agent'),
  ]);
  const email = 'person' + ordinal + '@example.invalid';
  const rows = new Map<string, string>();
  let otp = '';
  const env = {
    ALLOWED_ISSUER_HOSTS: 'home.example', DEMO_SSO_AUD: 'demo-sso', PRIVATE_AGENT_GATE: gate, resolve,
    deliver(mail: Mail) {
      if (mail.to !== email || otp || !/^[0-9]{6}$/.test(mail.code)) throw Error('unexpected_email_delivery');
      otp = mail.code;
    },
    AUTH_CODES: {
      get: async (k: string) => rows.get(k) ?? null,
      put: async (k: string, v: string) => { rows.set(k, v); },
      delete: async (k: string) => { rows.delete(k); },
      incr: async (k: string) => { const n = Number(rows.get(k) ?? 0) + 1; rows.set(k, String(n)); return n; },
      ttl: async () => null,
      compareAndSet: async (k: string, expected: string, value: string | null) => {
        if (rows.get(k) !== expected) return false;
        if (value === null) rows.delete(k); else rows.set(k, value);
        return true;
      },
    },
  };
  const post = (path: string, body: object, headers: Record<string, string> = {}) => ({
    request: new Request(home + '/connect/' + path, { method: 'POST', body: JSON.stringify(body),
      headers: { origin: home, host: 'home.example', 'content-type': 'application/json', 'x-real-ip': '203.0.113.7',
        'sec-fetch-site': 'same-origin', ...headers } }), env,
  });
  if (!(await start!(post('email/start', { email }))).ok || !otp) throw Error('private_email_start_refused');
  const t0 = performance.now();
  const response = await verify!(post('email/verify', { email, otp }));
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!response.ok || !cookie?.startsWith('__Host-ap-private=')) throw Error('private_email_verify_refused');
  const opened = await response.json() as { agent: string; status: string };
  const agent = addr.parse(opened.agent);
  if (opened.status !== 'reserved' || Object.keys(opened).length !== 2) throw Error('unexpected_email_session');
  const checked = await privateAgentAction!(post('private-agent', { action: 'summary' }, { cookie, 'x-home-agent': agent, 'x-home-private': 'reserved-v1' }));
  if (!checked.ok) throw Error('private_email_summary_refused');
  const session = reply.parse(await checked.json());
  if (session.action !== 'summary' || session.method !== 'email' || session.agent !== agent || session.chainId !== 31337)
    throw Error('private_email_summary_mismatch');
  if ([...rows.keys()].some(k => /^(emailotp|facet|owner):/.test(k))) throw Error('unexpected_private_write');
  return { agent, elapsedMs: performance.now() - t0 };
}
