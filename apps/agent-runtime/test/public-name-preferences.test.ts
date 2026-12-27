import { describe, expect, it, vi } from 'vitest';
import { buildVaultRecordScopeCaveat } from '@agenticprimitives/delegation';
import { PREFERENCES_RECORD, preferencesOf } from '@agenticprimitives/context';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { publicNamePreferences } from '../src/public-name-preferences.js';
import { PREFERENCES_SET, preferencesInvoker } from '../src/preferences-tools.js';

const owner = '0x' + 'ab'.repeat(20);
const request = { session: 'home-session', owner };
const defaults = { displayName: true, description: false, siteUrl: false };
const prefs = { ...preferencesOf(null), answer: { callMe: 'private' }, notify: { email: false } };
const verify = async (token: string) => token === request.session
  ? { ok: true as const, sa: owner } : { ok: false as const, status: 401, error: 'private error' };

// Real owner DO with a synthetic vault and an existing interactions grant.
function fixture() {
  const state = { data: null as unknown, offline: false, writes: 0 };
  const deps: InteractionsDeps = {
    async erc1271() { return true; },
    async vaultTool(_g, tool, args) {
      const a = args as { recordType: string; data?: unknown };
      if (state.offline) throw new Error('private backend error');
      if (a.recordType !== PREFERENCES_RECORD) throw new Error('unexpected record');
      if (tool === 'set_vault_record') {
        state.writes++;
        state.data = a.data;
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true, data: state.data });
    },
  };
  const cav = buildVaultRecordScopeCaveat([{
    server: 'demo-mcp', resources: [...REQUIRED_SCOPES, 'vault:person.preferences'], ops: ['read','write'],
  }] as never);
  const grant = { delegator: owner, delegate: '0x' + '45'.repeat(20), authority: '0x' + '0'.repeat(64),
    caveats: [{ ...cav, args: '0x' }], salt: '0', signature: '0x' + 'ab'.repeat(65) };
  const storage = new Map<string, unknown>([['state', {grant}]]);
  const obj = new InteractionsDO({ storage: {
    async get(k: string) { return storage.get(k); },
    async put(k: string, v: unknown) { storage.set(k, v); },
    async delete(k: string) { storage.delete(k); },
  }} as never, { RPC_URL: 'https://rpc.test', CHAIN_ID: '84532', MCP_URL: 'https://mcp.test', A2A_INTERNAL_MARKER: 'test' } as never, deps);
  const vault = vi.fn(async (person: string, op: string, body: Record<string, unknown>) => {
    const response = await obj.fetch(new Request('https://do/interactions/' + person + '/' + op, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ap-internal': 'test' }, body: JSON.stringify(body),
    }));
    return await response.json() as Record<string, unknown>;
  });
  return { state, vault, call: (body: unknown) => publicNamePreferences(body, verify, vault) };
}

describe('owner defaults for the Salt Exchange public name review', () => {
  it('reads only the flags and keeps unrelated preferences when saving', async () => {
    const { call, state } = fixture();
    const empty = await call(request);
    expect(empty.headers.get('cache-control')).toContain('no-store');
    expect(await empty.json()).toEqual({ ok: true, owner, defaults: null });
    state.data = prefs;
    expect(await (await call({ ...request, set: defaults })).json()).toEqual({ ok: true, owner, defaults });
    expect(state.data).toEqual({ ...prefs, saltExchangeNaming: defaults });
    expect(await (await call(request)).json()).toEqual({ ok: true, owner, defaults });
    expect(state.writes).toBe(1);
  });
  it('rejects app tokens, owner switches, extra fields, strings, incomplete flags and profile values before vault access', async () => {
    const { call, vault } = fixture();
    for (const invalid of [
      { session: 'app-token' }, { owner: '0x' + 'cc'.repeat(20) }, { owner: owner.toUpperCase() },
      { email: 'private' }, { set: 'private' }, { set: null }, { set: { displayName: false } },
      { set: { ...defaults, profile: 'private' } }, { set: { ...defaults, siteUrl: 'true' } },
    ]) {
      const res = await call({ ...request, ...invalid });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(await res.text()).not.toContain('private');
    }
    expect(vault).not.toHaveBeenCalled();
  });
  it('never treats a failed read or unrecognized record as an empty vault', async () => {
    const { state, call } = fixture();
    for (const data of [{ type: 'future' }, { ...prefs, saltExchangeNaming: 'private' }, null]) {
      state.data = data;
      state.offline = data === null;
      for (const body of [request, { ...request, set: defaults }]) {
        const response = await call(body);
        expect(response.status).toBe(503);
        expect(await response.text()).not.toContain('private');
      }
    }
    expect(state.writes).toBe(0);
  });
  it('preserves the latest naming flags when a stale model turn changes ordinary preferences', async () => {
    const { state, vault } = fixture();
    state.data = { ...prefs, saltExchangeNaming: defaults };
    const stale = { ...prefs, saltExchangeNaming: { ...defaults, siteUrl: true } };
    const write = vi.fn(async (person: string, recordType: string, record: unknown) =>
      ({ ok: (await vault(person, 'internal.coordination.vaultWrite', { recordType, record })).ok === true }));
    const run = (ok: boolean) => preferencesInvoker({
      readSubjectRecordStatus: async () => ({ ok, data: ok ? stale : null }), writeSubjectRecord: write,
    }, owner, owner)(PREFERENCES_SET, { style: 'brief' }, { step: {}, intent: {} } as never);
    await expect(run(false)).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
    const result = await run(true);
    expect(result).toMatchObject({ changed: true, preferences: { answer: { style: 'brief' } } });
    expect(JSON.stringify(result)).not.toContain('saltExchangeNaming');
    expect(state.data).toMatchObject({ ...prefs, saltExchangeNaming: defaults, answer: { style: 'brief', callMe: 'private' } });
    expect(preferencesOf(state.data)).not.toHaveProperty('saltExchangeNaming');
  });
});
