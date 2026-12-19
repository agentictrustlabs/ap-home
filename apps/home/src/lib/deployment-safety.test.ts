import { expect, it } from 'vitest';
import { assertHomeDeployment } from './deployment-safety.mjs';

it.each([undefined, 'production', 'undeclared', 'development '])('rejects demo configuration at stage %s', (stage) => {
  for (const setting of ['DEMO_PERSONA_KEYS', 'DEMO_PERSONA_KEYS_EXTRA', 'DEMO_PERSONA_KEYS_FUTURE',
    'DEMO_SIGNER_SECRET', 'DEMO_PERSONAS_ENABLED', 'DEMO_PERSONA_SYSTEM_SIGNING', 'DEV_OTP_ECHO',
    'DEMO_APPROVAL_STEWARD', 'NEXT_PUBLIC_ENABLE_DEMO_PEOPLE']) {
    expect(() => assertHomeDeployment({ ESTATE_STAGE: stage, [setting]: 'true' })).toThrow(setting);
  }
});

it('admits safe defaults and declared development without admitting client credentials', () => {
  const dev = { ESTATE_STAGE: 'development', DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_KEYS: 'synthetic' };
  expect(() => assertHomeDeployment({})).not.toThrow();
  expect(() => assertHomeDeployment({ ESTATE_STAGE: 'production', DEMO_PERSONAS_ENABLED: 'false' })).not.toThrow();
  expect(() => assertHomeDeployment(dev)).not.toThrow();
  expect(() => assertHomeDeployment({ ...dev, VERCEL_ENV: 'production' })).not.toThrow();
  expect(() => assertHomeDeployment({ ...dev, VERCEL_ENV: 'preview' })).toThrow('DEMO_PERSONA_KEYS');
  expect(() => assertHomeDeployment({ ...dev, DEMO_PERSONAS_ENABLED: 'false' })).toThrow('DEMO_PERSONA_KEYS');
  expect(() => assertHomeDeployment({ ...dev, NEXT_PUBLIC_DEMO_SIGNER_SECRET: 'synthetic' })).toThrow('NEXT_PUBLIC_DEMO_SIGNER_SECRET');
});
