// The session's own custody credential (spec 448 rule 1): taken from the verified principal, never from a request.
import { describe, it, expect } from 'vitest';
import { sessionCredential, sessionCustodies } from './session-custody';

const EOA = '0x1111111111111111111111111111111111111111';
const DIGEST = `0x${'ab'.repeat(32)}`;
const CSUB = '0x2222222222222222222222222222222222222222';
const p = (kind: string, id: string, role = 'custody-grade') => ({ principal: { kind, id, assurance: 'onchain-confirmed', role } }) as never;

describe('sessionCredential', () => {
  it('a wallet session is its EOA; a passkey session its credential digest', async () => {
    expect(await sessionCredential({}, p('siwe-eoa', EOA), 't', 'https://h')).toEqual({ kind: 'eoa', address: EOA });
    expect(await sessionCredential({}, p('passkey', DIGEST), 't', 'https://h')).toEqual({ kind: 'passkey', digest: DIGEST });
  });
  it('a login-grade session has none', async () => {
    expect(await sessionCredential({}, p('email', 'h', 'login-grade'), 't', 'https://h')).toBeNull();
  });
  it('an OIDC custody session is its C_sub, derived by the runtime from the SAME session token', async () => {
    const seen: Array<{ url: string; body?: string }> = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push({ url, body: init?.body as string | undefined });
      if (url.endsWith('/auth/csrf')) return new Response(JSON.stringify({ token: 'c' }), { headers: { 'set-cookie': 'agentic-csrf=c; Path=/' } });
      return new Response(JSON.stringify({ ok: true, custodian: CSUB }));
    }) as typeof fetch;
    const cred = await sessionCredential({ A2A_CUSTODY_URL: 'https://rt' }, p('oidc', 'iss#sub'), 'the-session', 'https://h', fetchFn);
    expect(cred).toEqual({ kind: 'eoa', address: CSUB });
    expect(JSON.parse(seen[1]!.body!)).toEqual({ session: 'the-session' });
  });
  it('an OIDC session with the key service unreachable has none (refusal, not a guess)', async () => {
    const fetchFn = (async () => { throw new Error('down'); }) as unknown as typeof fetch;
    expect(await sessionCredential({ A2A_CUSTODY_URL: 'https://rt' }, p('oidc', 'iss#sub'), 't', 'https://h', fetchFn)).toBeNull();
  });
});

describe('sessionCustodies', () => {
  it('asks the chain about the session credential only', async () => {
    const asked: unknown[] = [];
    const custodies = (async (_e: unknown, account: string, cred: unknown) => { asked.push([account, cred]); return true; }) as never;
    expect(await sessionCustodies({}, p('siwe-eoa', EOA), 't', 'https://h', CSUB as never, { custodies })).toBe(true);
    expect(asked).toEqual([[CSUB, { kind: 'eoa', address: EOA }]]);
    expect(await sessionCustodies({}, p('email', 'h', 'login-grade'), 't', 'https://h', CSUB as never, { custodies })).toBe(false);
  });
});
