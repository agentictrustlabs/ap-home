import { expect, it } from 'vitest';
import { custodyUnavailable } from './custody-unavailable';

it('does not silently demote a known identity or ignore a lost map when both stores are empty', () => {
  for (const known of [false, true]) {
    expect(custodyUnavailable('custody_root_changed', known)?.status).toBe(409);
    expect(custodyUnavailable('resolve_failed', known)?.status).toBe(503);
    expect(custodyUnavailable('production_key_configuration_incomplete', known)?.status).toBe(503);
  }
  const result = custodyUnavailable('synthetic-sensitive-error', true);
  expect(result?.status).toBe(503);
  expect(JSON.stringify(result)).not.toContain('synthetic-sensitive-error');
  expect(custodyUnavailable('custody not configured', false)).toBeNull();
});
