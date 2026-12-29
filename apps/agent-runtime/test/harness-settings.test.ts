import { describe, expect, it } from 'vitest';
import { settled, withHarnessSettings } from '../src/harness-settings.js';

describe('harness settings', () => {
  it('gives the same names, keeps bindings and one identity per env', () => {
    const kv = {}, env = { KV: kv, CHAIN_ID: '1', HARNESS_SETTINGS: '{"PLAN_REGRESSION_DEFAULT":"on"}' };
    const full = withHarnessSettings(env) as typeof env & { PLAN_REGRESSION_DEFAULT: string };
    expect([full.PLAN_REGRESSION_DEFAULT, full.KV === kv, withHarnessSettings(env) === full]).toEqual(['on', true, true]);
    const plain = { CHAIN_ID: '1' };
    expect(withHarnessSettings(plain)).toBe(plain);
  });
  it('refuses a name it may not carry, a name set twice and a value that is not text', () => {
    for (const env of [{ HARNESS_SETTINGS: '{"DELEGATION_MANAGER":"0x0"}' }, { WARM_AGENTS: 'a', HARNESS_SETTINGS: '{"WARM_AGENTS":"b"}' },
      { HARNESS_SETTINGS: '{"WARM_AGENTS":1}' }, { HARNESS_SETTINGS: '[]' }]) expect(() => withHarnessSettings(env)).toThrow();
  });
  it('an object class reads them from its env', () => {
    class Room { constructor(readonly ctx: object, readonly env: { WARM_AGENTS?: string }) {} word() { return this.env.WARM_AGENTS; } }
    const Settled = settled(Room);
    expect(new Settled({}, { HARNESS_SETTINGS: '{"WARM_AGENTS":"0x1"}' } as never).word()).toBe('0x1');
  });
});
