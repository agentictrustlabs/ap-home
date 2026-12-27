// POST /connect/estate-account-email: what the Home adds (the receipt, for the session's own person), and what it never says.
import { describe, expect, it } from 'vitest';
import { makeEstateAccountEmail } from './estate-account-email';
import type { EstateCredentialsDeps } from './estate-credentials';

const AGENT = 'eip155:41:0x' + 'ab'.repeat(20), ISSUER = 'did:pkh:eip155:41:0x' + '1'.repeat(40), RECEIPT = 'aGVhZGVy.cGF5bG9hZA.c2ln';
const jwk = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) });
const env = (over: object = {}) => ({ ESTATE_ACCOUNT_EMAIL: 'true', ESTATE_EMAIL_CREDENTIAL: 'true', MAILBOX_CHALLENGE: {}, MAILBOX_RECEIPT_JWK: jwk, MAILBOX_RECEIPT_ESTATE: 'pilot', MAILBOX_RECEIPT_ORIGIN: 'https://home.example', MAILBOX_RECEIPT_AUDIENCE: 'urn:x',
  ALLOWED_ISSUER_HOSTS: 'home.example', AUTH_CODES: { get: async () => null }, ...over });
function home(reply: { status?: number; json: unknown }, subject: string | null = AGENT) {
  const sent: { url: string; body: unknown }[] = [];
  const deps: EstateCredentialsDeps = { session: async () => subject, runtime: () => 'https://runtime.example', now: () => 1_800_000_000,
    fetch: (async (url: string, init: RequestInit) => { sent.push({ url, body: JSON.parse(String(init.body)) }); return Response.json(reply.json, { status: reply.status ?? 200 }); }) as never };
  const ask = async (body: unknown, e: object = env()) => { const r = await makeEstateAccountEmail(deps)({ env: e, request: new Request('https://home.example/connect/estate-account-email', { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify(body) }) }); return { status: r.status, body: await r.json() }; };
  return { sent, ask };
}

describe('the Home’s account-only email route', () => {
  it('is off by default, and asks the runtime nothing then', async () => {
    const h = home({ json: { held: false } });
    for (const over of [{ ESTATE_ACCOUNT_EMAIL: undefined }, { ESTATE_ACCOUNT_EMAIL: 'false' }, { ESTATE_EMAIL_CREDENTIAL: undefined }, { MAILBOX_CHALLENGE: undefined }]) expect(await h.ask({ action: 'status' }, env(over))).toEqual({ status: 200, body: { enabled: false } });
    expect(h.sent).toEqual([]);
  });
  it('returns the view’s own fields only, and says "not offered" for a person who is not listed', async () => {
    const h = home({ json: { held: true, standing: 'valid', issuer: ISSUER, validFrom: '2026-12-27T00:00:00Z', validUntil: '2027-01-26T00:00:00Z', receipt: RECEIPT, anchorSalt: '0x1' } });
    expect((await h.ask({ action: 'connect' })).body).toEqual({ enabled: true, view: { held: true, standing: 'valid', issuer: ISSUER, validFrom: '2026-12-27T00:00:00Z', validUntil: '2027-01-26T00:00:00Z' } });
    expect(h.sent).toEqual([{ url: 'https://runtime.example/session/estate-account-email', body: { action: 'connect' } }]);
    expect(await home({ status: 404, json: { error: 'not_configured' } }).ask({ action: 'status' })).toEqual({ status: 200, body: { enabled: false } });
    expect(await home({ status: 409, json: { error: 'credential_action_unavailable', why: 'x' } }).ask({ action: 'connect' })).toEqual({ status: 409, body: { error: 'credential_action_unavailable' } });
    expect((await home({ json: { nothing: 1 } }).ask({ action: 'status' })).status).toBe(503);
  });
  it('hands over a download only as the three things a verifier needs, and a view when it is not valid', async () => {
    const file = { credential: { id: 'urn:x' }, anchorSalt: '0x' + 'a'.repeat(64), agreement: { digest: '0x1' } };
    expect((await home({ json: { file: { ...file, receipt: RECEIPT } } }).ask({ action: 'export' })).body).toEqual({ enabled: true, file });
    expect((await home({ json: { held: true, standing: 'suspended' } }).ask({ action: 'export' })).body).toEqual({ enabled: true, view: { held: true, standing: 'suspended' } });
    expect((await home({ json: { file: { credential: 'x' } } }).ask({ action: 'export' })).status).toBe(503);
    expect((await home({ json: { file } }).ask({ action: 'status' })).status).toBe(503);   // never where it was not asked for
  });
  it('refuses a caller without a session and a body that names anything else', async () => {
    expect((await home({ json: { held: false } }, null).ask({ action: 'status' })).status).toBe(401);
    for (const body of [{ action: 'issue' }, { action: 'connect', agent: AGENT }, { action: 'connect', receipt: RECEIPT }, null]) expect((await home({ json: { held: false } }).ask(body)).status).toBe(400);
  });
});
