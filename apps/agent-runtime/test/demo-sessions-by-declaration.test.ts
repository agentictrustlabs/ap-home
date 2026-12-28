import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { demoSessionsRefused } from '../src/custody-oidc.js';

it('admits demo people only on an estate that declares them', () => {
  expect(demoSessionsRefused({ ESTATE_ID: 'faithnet', DEMO_PERSONAS_ENABLED: 'true' })).toBe(false);
  for (const v of [undefined, '', 'false', 'TRUE', '1']) expect(demoSessionsRefused({ ESTATE_ID: 'x', DEMO_PERSONAS_ENABLED: v })).toBe(true);
});
it('AP1 stays closed to demo people; Faithnet is open', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const block = (id: string) => toml.split(`ESTATE_ID = "${id}"\n`)[1]!.split('\n[')[0]!;
  expect(block('ap1-estate')).not.toMatch(/^DEMO_PERSONAS_ENABLED = "true"/m);
  expect(block('faithnet')).toMatch(/^DEMO_PERSONAS_ENABLED = "true"/m);
});
