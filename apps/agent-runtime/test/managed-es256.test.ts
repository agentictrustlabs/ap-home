import { describe, expect, it, vi } from 'vitest';
import { LocalEs256Signer, p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { createManagedEs256 } from '../src/evidence/managed-es256.js';

const keyUrl = 'https://issuer-test.vault.azure.net/keys/release/' + 'a'.repeat(32);
const clientId = '9dbd54bc-0000-4000-a000-333333333333';
const signing = LocalEs256Signer.generate();
const publicKeyJwk = signing.publicJwk();
const message = new TextEncoder().encode('header.payload');
const token = () => Response.json({ token_type: 'Bearer', access_token: 'test-access' });

describe('remote evidence signing under a separate managed identity', () => {
  it('only authorizes the versioned endpoint and verifies the returned signature', async () => {
    const signature = await signing.sign(message);
    const send = vi.fn().mockResolvedValueOnce(token()).mockResolvedValueOnce(
      Response.json({ kid: keyUrl, value: Buffer.from(signature).toString('base64url') }),
    );
    const service = createManagedEs256({ keyUrl, publicKeyJwk, clientId, fetch: send });
    expect(service.kid).toBe(p256JwkThumbprint(publicKeyJwk));
    expect(await service.sign(message)).toEqual(signature);
    const [first, second] = send.mock.calls;
    const imds = new URL(first![0]);
    expect(imds.origin).toBe('http://169.254.169.254');
    expect(imds.searchParams.get('client_id')).toBe(clientId);
    expect(imds.searchParams.get('resource')).toBe('https://vault.azure.net');
    expect(first![1]).toMatchObject({ redirect:'error', headers:{ Metadata:'true' } });
    expect(second![0]).toBe(keyUrl + '/sign?api-version=7.4');
    expect(second![1]).toMatchObject({ redirect:'error', headers:{ authorization:'Bearer test-access' } });
    expect(JSON.parse(second![1].body)).toEqual({ alg: 'ES256',
      value: Buffer.from(await crypto.subtle.digest('SHA-256', message)).toString('base64url') });
  });

  it('rejects an unversioned key, a substituted service, private JWK, redirect, failure or mismatching signature', async () => {
    const send = vi.fn();
    const config = { keyUrl, publicKeyJwk, clientId, fetch:send };
    for (const invalid of [keyUrl.replace('https:', 'http:'), keyUrl.replace('.net/', '.net.example/'),
        keyUrl.split('/').slice(0,-1).join('/'), keyUrl + '?target=other'])
      expect(() => createManagedEs256({ ...config, keyUrl: invalid })).toThrow();
    expect(() => createManagedEs256({ ...config, publicKeyJwk: { ...publicKeyJwk, d:'never' } as typeof publicKeyJwk })).toThrow();
    expect(send).not.toHaveBeenCalled();
    const service = createManagedEs256(config);
    const value = Buffer.from(await LocalEs256Signer.generate().sign(message)).toString('base64url');
    for (const response of [Response.json({kid:keyUrl,value}), Response.json({kid:'other',value}),
        new Response('private failure', {status:502}), Response.redirect('https://other.invalid')]) {
      send.mockResolvedValueOnce(token()).mockResolvedValueOnce(response);
      await expect(service.sign(message)).rejects.toThrow(/^managed_signature_unavailable$/);
    }
    send.mockRejectedValueOnce(Error('private upstream diagnostics'));
    await expect(service.sign(message)).rejects.toThrow(/^managed_signature_unavailable$/);
  });
});
