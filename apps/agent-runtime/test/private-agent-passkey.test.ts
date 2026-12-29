import { it, expect } from 'vitest';
import { softwarePasskey } from './helpers/reserved-passkey.js';
import { toHex, type Hex } from 'viem';
import { verifyPrivatePasskey } from '../src/private-agent-passkey.js';

const hostname = 'home.example.test', iss = 'https://' + hostname;
const rand = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

it('requires an authentic canonical WebAuthn proof for the correct issuer, RP, challenge and key', async () => {
  const {proof:sign} = await softwarePasskey(iss), ok = await sign();
  expect(await verifyPrivatePasskey(ok, iss)).toBe(true);
  for (const bad of [
    { ...ok, x: rand() }, { ...ok, challenge: rand() }, { ...ok, credentialIdDigest: rand() },
    { ...ok, signature: (ok.signature + '00') as Hex }, { ...ok, signature:'0x03' as Hex },
    await sign({ origin: 'https://other.example.test' }), await sign({ crossOrigin: true }),
    await sign({ topOrigin: iss }), await sign({ type: 'webauthn.create' }),
    await sign({}, '01'), await sign({}, '04'), await sign({}, '05', 'example.test'),
  ]) expect(await verifyPrivatePasskey(bad, iss)).toBe(false);
});
