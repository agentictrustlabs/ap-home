// Audit 2026-12-02 P6-3 — the ap_sso cookie lives as long as the bearer it carries, never 30 days around a one-hour token.
import { describe, it, expect } from 'vitest';
import { ssoCookieMaxAge } from './sso-cookie';

const jwt = (payload: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;

describe('ssoCookieMaxAge', () => {
  it('is the token\'s remaining life', () => {
    expect(ssoCookieMaxAge(jwt({ exp: 1_000_3600 }), 1_000_0000)).toBe(3600);
  });
  it('is capped at 30 days for a long-lived token', () => {
    expect(ssoCookieMaxAge(jwt({ exp: 1_000_0000 + 10 * 365 * 86400 }), 1_000_0000)).toBe(30 * 86400);
  });
  it('is 0 (not written) for an expired token or one with no exp', () => {
    expect(ssoCookieMaxAge(jwt({ exp: 5 }), 1_000_0000)).toBe(0);
    expect(ssoCookieMaxAge(jwt({}), 1_000_0000)).toBe(0);
    expect(ssoCookieMaxAge('opaque', 1_000_0000)).toBe(0);
  });
});
