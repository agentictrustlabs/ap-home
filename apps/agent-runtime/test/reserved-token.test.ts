// Spec 471. A token for an account that is not deployed names a real person, is really signed by the Home, and must
// still open nothing at the runtime.
import { afterEach, expect, it, vi } from 'vitest';
import { generateBrokerKeypair, publishJwks, mintIdToken } from '@agenticprimitives/connect';
import { verifyRelyingIdToken } from '../src/custody-oidc.js';

afterEach(() => vi.unstubAllGlobals());
it('refuses a reserved person’s token and still takes a deployed one', async () => {
  const signer = await generateBrokerKeypair('ES256') as never as Parameters<typeof mintIdToken>[1];
  const { mintMarkedIdToken, RESERVED_ACCOUNT } = await import('../../home/server/_lib/demo-provenance');
  vi.stubGlobal('fetch', async () => Response.json(await publishJwks([signer as never])));
  const env = { BROKER_ISS: 'https://www.reserved.example', BROKER_JWKS_URL: 'https://www.reserved.example/jwks' } as never;
  const input = { iss: 'https://www.reserved.example', sub: 'eip155:34348:0x' + 'ab'.repeat(20), aud: 'seed-bible-reader', nonce: 'n', ttlSeconds: 600 } as Parameters<typeof mintIdToken>[0];
  expect(await verifyRelyingIdToken(await mintIdToken(input, signer), env)).toMatchObject({ ok: true, clientId: 'seed-bible-reader' });
  expect(await verifyRelyingIdToken(await mintMarkedIdToken(input, signer, RESERVED_ACCOUNT), env)).toMatchObject({ ok: false, error: 'account_not_deployed' });
});
