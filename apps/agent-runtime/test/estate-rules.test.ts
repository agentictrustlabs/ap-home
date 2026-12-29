import { describe, expect, it } from 'vitest';
import { withEstateRules } from '../src/evidence/estate-rules.js';
import EstateApprover from '../src/evidence/estate-approver-worker.js';
import EstateAuthority from '../src/evidence/estate-authority-worker.js';
import { EstateSignerStation } from '../src/evidence/estate-signer-worker.js';

describe('an estate\'s credential rules come from its bundled file alone', () => {
  it('gives each rule as text and keeps the other bindings', () => {
    const out = withEstateRules({ TOWN_EPOCH: 'e' } as Record<string, unknown>, { SIGNER_CONFIG: { a: 1 } });
    expect(out).toMatchObject({ TOWN_EPOCH: 'e', SIGNER_CONFIG: '{"a":1}', AUTHORITY_CONFIG: undefined });
  });
  it('ignores a variable with a rule\'s name', () => {
    expect(withEstateRules({ SIGNER_CONFIG: 'variable' }, {}).SIGNER_CONFIG).toBeUndefined();
    expect(withEstateRules({ SIGNER_CONFIG: 'variable' }, { SIGNER_CONFIG: {} }).SIGNER_CONFIG).toBe('{}');
  });
  it('a Worker built without its estate\'s file refuses', async () => {
    const env = { SIGNER_CONFIG: '{}', AUTHORITY_CONFIG: '{}', ISSUANCE_STANDING: '{}' };
    const ctx = { storage: { sql: { exec: () => ({ toArray: () => [] }) } } };
    for (const Worker of [EstateApprover, EstateAuthority, EstateSignerStation]) {
      const worker = new (Worker as unknown as new (c: unknown, e: unknown) => { fetch(r: Request): Promise<Response> })(ctx, env);
      expect((await worker.fetch(new Request('https://x.internal/', { method: 'POST', body: '{}' }))).status).toBe(403);
    }
  });
});
