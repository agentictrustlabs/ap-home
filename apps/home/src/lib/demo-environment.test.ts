import { afterEach, expect, it, vi } from 'vitest';
import { makeEnv } from '../../app/_lib/env';

vi.mock('../../app/_lib/kv', () => ({ kv: {} }));
afterEach(() => vi.unstubAllEnvs());

it.each([
  ['production', 'production'], ['development', 'preview'], [undefined, undefined],
])('withholds demo credentials at estate stage %s and hosting target %s', (stage, target) => {
  vi.stubEnv('ESTATE_STAGE', stage);
  vi.stubEnv('VERCEL_ENV', target);
  vi.stubEnv('DEMO_PERSONAS_ENABLED', 'true');
  vi.stubEnv('DEMO_PERSONA_SYSTEM_SIGNING', 'true');
  vi.stubEnv('DEMO_SIGNER_SECRET', 'example');
  vi.stubEnv('DEMO_PERSONA_KEYS', 'example');
  vi.stubEnv('DEMO_PERSONA_KEYS_STEWARD', 'example');
  vi.stubEnv('DEMO_APPROVAL_STEWARD', 'example');
  const env = makeEnv();
  expect(env.DEMO_PERSONAS_ENABLED).toBe('false');
  expect(env.DEMO_PERSONA_SYSTEM_SIGNING).toBe('false');
  expect(env.DEMO_SIGNER_SECRET).toBeUndefined();
  expect(env.DEMO_PERSONA_KEYS).toBeUndefined();
  expect(env.DEMO_PERSONA_KEYS_STEWARD).toBeUndefined();
  expect(env.DEMO_APPROVAL_STEWARD).toBeUndefined();
});

it('preserves an explicitly enabled development estate at its deployed host', () => {
  vi.stubEnv('ESTATE_STAGE', 'development');
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('DEMO_PERSONAS_ENABLED', 'true');
  vi.stubEnv('DEMO_PERSONA_KEYS', 'example');
  expect(makeEnv().DEMO_PERSONA_KEYS).toBe('example');
});
