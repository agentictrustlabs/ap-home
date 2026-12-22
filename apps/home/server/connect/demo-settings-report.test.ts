// HOME-integration review item 6: `check:estate-shape --home <url>` compares a DEPLOYED Home's demo settings with the
// estate declaration, so the Home reports the two settings it runs with — booleans only, on and off alike.
import { describe, it, expect } from 'vitest';
const { onRequestGet } = await import('./demo-accounts');

describe('the Home reports its demo settings (spec 448 §D)', () => {
  it('off: 404, and the settings say so', async () => {
    const r = await onRequestGet({ request: new Request('https://h/connect/demo-personas'), env: { ESTATE_STAGE: 'development', DEMO_PERSONA_SYSTEM_SIGNING: 'true' } } as never);
    expect(r.status).toBe(404);
    expect(((await r.json()) as { settings: unknown }).settings).toEqual({ DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'true' });
  });
  it('on: exactly "true" reads as on; anything else as off', async () => {
    const r = await onRequestGet({ request: new Request('https://h/connect/demo-personas'), env: { ESTATE_STAGE: 'development', DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_SYSTEM_SIGNING: ' true ', DEMO_PERSONA_KEYS: '{}' } } as never);
    expect(((await r.json()) as { settings: unknown }).settings).toEqual({ DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_SYSTEM_SIGNING: 'false' });
  });
});
