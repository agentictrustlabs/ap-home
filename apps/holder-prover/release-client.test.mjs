import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRelease } from './release-client.mjs';

const config = { tenantId: 'test-one', chainId: 41, token: 's'.repeat(48), origin: 'https://release.example.invalid' };
const input = {
  holder: '0x' + 'ab'.repeat(20), actor: '0x' + 'ba'.repeat(20),
  device: { tenantId: config.tenantId, keyId: 'holder-device', baseUrl: 'https://untrusted.invalid' },
  standing: { chainId: config.chainId, wire: { salt: '11' }, unrelated: 'private' },
  mandate: { salt: '12' }, statement: { audience: 'https://venue.invalid' },
  credential: { jwt: 'private', disclosures: ['private'] },
};
const message = new TextEncoder().encode('openac:https://venue.invalid:00112233445566778899aabbccddeeff');

test('the prover transmits only the authorized challenge context to its configured release service', async () => {
  const signature = Buffer.alloc(64, 7);
  const send = async (target, init) => {
    assert.equal(target, config.origin + '/v1/credential-evidence');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Bearer ' + config.token);
    assert.deepEqual(JSON.parse(init.body), {
      tenantId: config.tenantId, chainId: config.chainId,
      request: { kind: 'presentation', holder: input.holder, actor: input.actor, keyId: input.device.keyId,
        statement: input.statement, parent: input.standing.wire, mandate: input.mandate, challenge: new TextDecoder().decode(message) },
    });
    return Response.json({ signature:signature.toString('base64url') });
  };
  assert.deepEqual(await deviceRelease({ ...config, send }, input).sign(message), Uint8Array.from(signature));
});

test('wrong authority, tenant, chain or unavailable external signature stops the prover', async () => {
  for (const wrong of [{ chainId:42 }, { tenantId:'other' }, { origin:'http://localhost' }, { token:'' }])
    assert.throws(() => deviceRelease({ ...config, ...wrong }, input));
  for (const response of [new Response('private', {status:403}), Response.redirect('https://other.invalid'),
      Response.json({ evidenceToken:'not a device signature' }), Response.json({ signature:'broken' })]) {
    const signer = deviceRelease({ ...config, send:async()=>response }, input);
    await assert.rejects(signer.sign(message), /presentation_release_refused/);
  }
});
