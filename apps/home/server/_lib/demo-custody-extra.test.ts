import { describe, expect, it } from 'vitest';
import { demoPersonaFor, listDemoPersonas, mergeRegistries } from './demo-custody';

const K1 = `0x${'11'.repeat(32)}`, K2 = `0x${'22'.repeat(32)}`, K3 = `0x${'33'.repeat(32)}`;
const A = `0x${'a'.repeat(40)}`, B = `0x${'b'.repeat(40)}`, C = `0x${'c'.repeat(40)}`;
const primary = JSON.stringify({ alice: { sa: A, eoaPrivateKey: K1, name: 'Alice' }, seedreader: { sa: B, eoaPrivateKey: K2 } });

describe('DEMO_PERSONA_KEYS_EXTRA — additive only', () => {
  it('adds the Family custodian without replacing another address or handle, and removes cached entries', () => {
    const family = JSON.stringify({ 'ap-family': { sa: C, eoaPrivateKey: K3 }, ALICE: { sa: `0x${'d'.repeat(40)}`, eoaPrivateKey: K3 }, replacement: { sa: B, eoaPrivateKey: K3 } });
    const merged = mergeRegistries(primary, undefined, undefined, undefined, family);
    expect([...merged.keys()].sort()).toEqual([A, B, C]);
    expect(merged.get(A)?.handle).toBe('alice');
    expect(merged.get(B)?.privateKey).toBe(K2);
    const env = { DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_KEYS: primary, DEMO_PERSONA_KEYS_FAMILY: family } as never;
    expect(demoPersonaFor(env, 'ap-family')?.sa).toBe(C);
    expect(demoPersonaFor({ ...env as object, DEMO_PERSONA_KEYS_FAMILY: '{}' } as never, 'ap-family')).toBeNull();
  });
  it('adds a persona the primary roster does not hold, and keeps every primary persona', () => {
    const m = mergeRegistries(primary, JSON.stringify({ 'demo-publisher': { sa: C, eoaPrivateKey: K3, name: 'Demo Publisher' } }));
    expect([...m.keys()].sort()).toEqual([A, B, C]);
    expect(m.get(C)?.handle).toBe('demo-publisher');
  });
  it('can never replace or re-key a persona already in the primary roster', () => {
    const m = mergeRegistries(primary, JSON.stringify({ mallory: { sa: A, eoaPrivateKey: K3 }, [B]: K3 }));
    expect(m.get(A)?.handle).toBe('alice');
    expect(m.get(A)?.privateKey).toBe(K1);
    expect(m.get(B)?.privateKey).toBe(K2);
  });
  it('a missing or malformed extra secret changes nothing', () => {
    for (const extra of [undefined, '', 'not json', '[]', '{"x":{"sa":"nope"}}']) {
      expect([...mergeRegistries(primary, extra).keys()].sort()).toEqual([A, B]);
    }
  });
  it('the Home resolves an extra persona by handle and lists it', () => {
    const env = { DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_KEYS: primary, DEMO_PERSONA_KEYS_EXTRA: JSON.stringify({ 'demo-publisher': { sa: C, eoaPrivateKey: K3 } }) } as never;
    expect(demoPersonaFor(env, 'demo-publisher')?.sa).toBe(C);
    expect(listDemoPersonas(env).map((p) => p.handle).sort()).toEqual(['alice', 'demo-publisher', 'seedreader']);
  });
});


describe('independently managed additional demo roster', () => {
  it('adds a persona without replacing either existing roster', () => {
    const extra = JSON.stringify({ extra: { sa: B, eoaPrivateKey: K2 } });
    const additional = JSON.stringify({ calvary: { sa: C, eoaPrivateKey: K3 }, replacePrimary: { sa: A, eoaPrivateKey: K3 }, replaceExtra: { sa: B, eoaPrivateKey: K3 } });
    const merged = mergeRegistries(primary, extra, additional);
    expect(merged.get(C)?.handle).toBe('calvary');
    expect(merged.get(A)?.privateKey).toBe(K1);
    expect(merged.get(B)?.privateKey).toBe(K2);
  });
  it('refreshes the cached registry when the additional roster changes', () => {
    const env = { DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_KEYS: primary, DEMO_PERSONA_KEYS_ADDITIONAL: JSON.stringify({ calvary: { sa: C, eoaPrivateKey: K3 } }) } as never;
    expect(demoPersonaFor(env, 'calvary')?.sa).toBe(C);
    expect(demoPersonaFor({ ...env as object, DEMO_PERSONA_KEYS_ADDITIONAL: '{}' } as never, 'calvary')).toBeNull();
  });
});

describe('independent ISL scientist roster', () => {
  it('adds scientists while protecting existing addresses and sign-in handles', () => {
    const isl = JSON.stringify({ elena: { sa: C, eoaPrivateKey: K3 }, ALICE: { sa: `0x${'d'.repeat(40)}`, eoaPrivateKey: K3 }, replaceSeedreader: { sa: B, eoaPrivateKey: K3 } });
    const merged = mergeRegistries(primary, undefined, undefined, isl);
    expect([...merged.keys()].sort()).toEqual([A, B, C]);
    expect(merged.get(A)?.handle).toBe('alice');
    expect(merged.get(B)?.privateKey).toBe(K2);
    expect(merged.get(C)?.handle).toBe('elena');
  });
  it('Home sign-in sees a newly configured scientist and invalidates its cache when removed', () => {
    const env = { DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_KEYS: primary, DEMO_PERSONA_KEYS_ISL: JSON.stringify({ elena: { sa: C, eoaPrivateKey: K3 } }) } as never;
    expect(demoPersonaFor(env, 'elena')?.sa).toBe(C);
    expect(demoPersonaFor({ ...env as object, DEMO_PERSONA_KEYS_ISL: '{}' } as never, 'elena')).toBeNull();
  });

  it('a moved persona signs in as the new account and the earlier one stays reachable', () => {
    const D = `0x${'d'.repeat(40)}`;
    const handle = [...mergeRegistries(primary, undefined).values()].find((p) => p.sa === A)!.handle;
    const m = mergeRegistries(primary, undefined, undefined, undefined, undefined, undefined, JSON.stringify({ [handle]: { sa: D, eoaPrivateKey: K3 } }));
    expect(m.get(D)?.handle).toBe(handle);
    expect(m.get(A)?.handle).toBe(`${handle}-before`);
    expect(m.get(A)?.privateKey).toBe(mergeRegistries(primary, undefined).get(A)?.privateKey);
    expect([...m.keys()].sort()).toEqual([A, B, D].sort());
  });

  it('a moved entry never re-keys an account that is already listed', () => {
    const m = mergeRegistries(primary, undefined, undefined, undefined, undefined, undefined, JSON.stringify({ mallory: { sa: A, eoaPrivateKey: K3 } }));
    expect(m).toEqual(mergeRegistries(primary, undefined));
  });
});
