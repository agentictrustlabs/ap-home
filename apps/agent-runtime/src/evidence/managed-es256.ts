// Operator process only. The VM's assigned identity can sign with one
// versioned vault key. No workload receives a private key or an Azure token.
import { p256JwkThumbprint } from '@agenticprimitives/key-custody';

export type ManagedSigningOptions = {
  keyUrl: string;
  publicKeyJwk: { kty: string; crv: string; x: string; y: string };
  clientId: string;
  fetch?: typeof fetch;
};

export function createManagedEs256(options: ManagedSigningOptions) {
  const { keyUrl, clientId, fetch: send = fetch } = options;
  const { kty, crv, x, y } = options.publicKeyJwk;
  if (!/^https:\/\/[a-z][a-z0-9-]{1,22}[a-z0-9]\.vault\.azure\.net\/keys\/[A-Za-z0-9-]{1,127}\/[a-f0-9]{32}$/.test(keyUrl) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(clientId) ||
      kty !== 'EC' || crv !== 'P-256' || 'd' in options.publicKeyJwk ||
      ![x, y].every(v => typeof v === 'string' && /^[\w-]{43}$/.test(v) && Buffer.from(v, 'base64url').toString('base64url') === v))
    throw Error('managed_key_invalid');
  const kid = p256JwkThumbprint({ x, y });
  const tokenUrl = new URL('http://169.254.169.254/metadata/identity/oauth2/token');
  tokenUrl.search = new URLSearchParams({
    'api-version': '2018-02-01', resource: 'https://vault.azure.net', client_id: clientId,
  }).toString();

  return {
    alg: 'ES256' as const, kid,
    async sign(message: Uint8Array): Promise<Uint8Array> {
      try {
        const bytes = Uint8Array.from(message);
        const publicKey = await crypto.subtle.importKey('jwk', { kty, crv, x, y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        const value = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('base64url');
        const config = { redirect: 'error' as const, credentials: 'omit' as const, signal: AbortSignal.timeout(8_000) };
        const token = await send(tokenUrl.href, { ...config, headers: { Metadata: 'true' } });
        if (token.status !== 200 || token.redirected) throw Error();
        const credentials = await token.json() as { access_token?: unknown; token_type?: unknown };
        if (credentials?.token_type !== 'Bearer' || typeof credentials.access_token !== 'string' ||
            !credentials.access_token || /\s/.test(credentials.access_token)) throw Error();
        const result = await send(keyUrl + '/sign?api-version=7.4', {
          ...config, method: 'POST',
          headers: { authorization: 'Bearer ' + credentials.access_token, 'content-type': 'application/json' },
          body: JSON.stringify({ alg: 'ES256', value }),
        });
        if (result.status !== 200 || result.redirected) throw Error();
        const data = await result.json() as { kid?: unknown; value?: unknown };
        if (data?.kid !== keyUrl || typeof data.value !== 'string' || !/^[\w-]{86}$/.test(data.value)) throw Error();
        const signature = Buffer.from(data.value, 'base64url');
        if (signature.toString('base64url') !== data.value ||
            !await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, Uint8Array.from(signature), bytes)) throw Error();
        return Uint8Array.from(signature);
      } catch {
        throw Error('managed_signature_unavailable');
      }
    },
  };
}
