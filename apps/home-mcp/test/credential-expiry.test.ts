import { describe, it, expect, vi } from 'vitest';
import { AS_DEFAULTS } from '@agenticprimitives/mcp-oauth';
import app from '../src/index.js';
import { ensureKeyClient, KEY_ACCESS_TTL_SECONDS } from '../src/operator.js';
import { kekFrom, sealWire, sha256b64 } from '../src/store.js';
import { database } from './fixtures/oauth-store.js';

const origin = 'https://mcp.example';
const resource = origin + '/mcp';
const sub = 'eip155:34348:0x' + 'a'.repeat(40);
const start = Date.UTC(2026, 11, 5);
const verifier = 'v'.repeat(48);

describe('M4 issuer and protected resource using the Home MCP SQLite store', () => {
  it.each([
    { credential: 'home-mcp-access', connectionKey: false, lifetime: AS_DEFAULTS.accessTtlSeconds },
    { credential: 'home-mcp-connection-key', connectionKey: true, lifetime: KEY_ACCESS_TTL_SECONDS },
    { credential: 'home-mcp-refresh', connectionKey: false, lifetime: AS_DEFAULTS.refreshTtlSeconds },
  ])('$credential accepts before expiry, refuses at expiry and accepts a new grant', async ({ credential, connectionKey, lifetime }) => {
    const { object, db, open } = database();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const env = { STORE: { get: () => object, idFromName: () => 'local' },
      HOME_MCP_PRIVATE_KEY: '0x' + '1'.repeat(64), TOKEN_SECRET: 'expiry-test' };
    const get = (token: string) => app.request(resource, { method: 'POST', headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) }, env as never);
    const form = (params: Record<string, string>) => app.request(origin + '/oauth/token',
      { method: 'POST', body: new URLSearchParams(params) }, env as never);
    try {
      const store = open();
      const redirect = connectionKey ? origin + '/connect/key/done' : 'https://client.example/callback';
      const reg = connectionKey ? await ensureKeyClient(store, origin) : await (await app.request(origin + '/oauth/register',
        { method: 'POST', body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }) }, env as never)).json();
      const client = reg.client_id;
      expect(typeof client).toBe('string');
      const { enc, iv } = await sealWire(await kekFrom(env.TOKEN_SECRET), {} as never);
      await store.putPerson({ sub, agent: sub.split(':')[2], client_ids: [client], wire_enc: enc, wire_iv: iv, wire_ref: '', connected_at: start });
      const challenge = await sha256b64(verifier);
      const issue = async () => {
        const code = crypto.randomUUID();
        await store.putCode({ code, sub, client_id: client, scope: ['ask'], resource,
          redirect_uri: redirect, code_challenge: challenge, created_at: Date.now() });
        const response = await form({ grant_type: 'authorization_code', client_id: client, resource, redirect_uri: redirect, code, code_verifier: verifier });
        expect(response.status).toBe(200);
        return await response.json() as { access_token: string; refresh_token: string; expires_in: number };
      };
      const exchange = (token: string) => form({ grant_type: 'refresh_token', client_id: client, resource, refresh_token: token });
      const original = await issue();
      const deadline = start + lifetime * 1000;
      if (credential === 'home-mcp-refresh') {
        // A successful refresh spends its token. Obtain a separate same-time pair for the before-expiry control.
        const control = await issue();
        clock.mockReturnValue(deadline - 1);
        expect((await exchange(control.refresh_token)).status).toBe(200);
        clock.mockReturnValue(deadline);
        const expired = await exchange(original.refresh_token);
        expect(expired.status).toBe(400);
        expect(await expired.json()).toMatchObject({ error: 'invalid_grant' });
        expect((await exchange((await issue()).refresh_token)).status).toBe(200);
      } else {
        expect(original.expires_in).toBe(lifetime);
        const hash = await sha256b64(env.TOKEN_SECRET + ':' + original.access_token);
        clock.mockReturnValue(deadline - 1);
        expect((await get(original.access_token)).status).toBe(200);
        clock.mockReturnValue(deadline);
        expect(await store.getToken(hash)).toBeNull();
        expect((await get(original.access_token)).status).toBe(401);
        expect((await get((await issue()).access_token)).status).toBe(200);
        expect((await get(original.access_token)).status).toBe(401);
      }
    } finally { clock.mockRestore(); db.close(); }
  });
});
