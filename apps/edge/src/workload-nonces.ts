// Spec 450 §5.3. One private, strongly consistent object per (purpose, nonce) pair.
// The signature verifier invokes consume only after authenticating the message. No public route.
import type { HttpSignatureNonceStore } from '@agenticprimitives/admission';

export function workloadNonces(namespace: DurableObjectNamespace): HttpSignatureNonceStore {
  return {
    async consume(keyid, nonce, expiresAt) {
      if (!keyid || !nonce || keyid.length > 256 || nonce.length > 256) throw Error('Invalid replay identifier');
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([keyid, nonce])));
      const id = namespace.idFromName(Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2,'0')).join(''));
      const result = await namespace.get(id).fetch('https://internal/consume', {
        method: 'POST', body: String(expiresAt), redirect: 'error',
      });
      if (result.status === 204) return 'consumed';
      if (result.status === 409) return 'replay';
      throw Error('Nonce storage unavailable');
    },
  };
}

export class WorkloadNonceDO {
  private readonly storage: DurableObjectStorage;
  constructor(state: DurableObjectState) { this.storage = state.storage; }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST' || request.url !== 'https://internal/consume') return new Response(null,{status:404});
    const expiresAt = Number(await request.text());
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(expiresAt) || expiresAt < now || expiresAt > now + 120)
      return new Response(null,{status:400});
    const first = await this.storage.transaction(async tx => {
      if (await tx.get('until') !== undefined) return false;
      // Keep the decision past the strict profile's maximum lifetime and skew.
      const until = (expiresAt + 180) * 1000;
      await tx.put('until', until);
      await tx.setAlarm(until);
      return true;
    });
    return new Response(null,{ status:first ? 204 : 409 });
  }

  async alarm(): Promise<void> {
    await this.storage.transaction(async tx => {
      const until = await tx.get<number>('until');
      if (until === undefined) return;
      if (until <= Date.now()) await tx.delete('until');
      else await tx.setAlarm(until);
    });
  }
}
