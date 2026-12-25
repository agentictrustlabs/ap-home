// THE INDEPENDENT OBSERVER, as the issuer vault reaches it (Ring 0 spec 465 §6.2.1; ap-federation `apps/observer`).
//
// The observer is another operator's service in another account, so it is reached over HTTPS and by no other
// mechanism. It is TOLD three things and no more: the issuer, the sequence and the opaque on-chain commitment. Not
// the credential count and not the inventory digest. Everything else it reads from public ground itself.
//
//   POST <ISSUER_OBSERVER_URL>/v1/observe       { issuer, sequence, commitment } → 200 IssuerStatusReadbackV1 | 404
//   POST <ISSUER_OBSERVER_URL>/v1/observation   the same body                    → 200 the signed witness      | 404
//
// The body is `application/json`, at most 512 bytes, with exactly those three members; the observer answers 404 to
// anything else. It keeps one reading per (issuer, sequence, commitment) for four minutes and signs the witness over
// the reading `observe` last returned, so a caller asks for the read-back first and for the witness straight after.
//
// Nothing the observer answers is trusted here: the read-back goes to the receipt store and the witness to the
// ERC-1271 verifier (issuer-status-receipt.ts, issuer-publication-observer.ts). A mismatch, an error or no answer is
// null: not observed, and the issuance stays pending.
import type { Hex32 } from '@agenticprimitives/verifiable-credentials';

export interface ObserverQuestion { issuer: string; sequence: number; commitment: Hex32 }
export interface IssuerObserver {
  /** The observer's `IssuerStatusReadbackV1` for this publication, or null. */
  observe(question: ObserverQuestion): Promise<unknown | null>;
  /** The observer's signed `IssuerPublicationObservationV1` witness for this publication, or null. */
  observation(question: ObserverQuestion): Promise<unknown | null>;
}
type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The exact body the observer accepts: a new object with these three members, in this order, and nothing else. */
export function observerBody(q: ObserverQuestion): string {
  if (typeof q?.issuer !== 'string' || !/^eip155:[1-9]\d{0,15}:0x[0-9a-f]{40}$/.test(q.issuer) || !Number.isSafeInteger(q.sequence) || q.sequence < 1 ||
      typeof q.commitment !== 'string' || !/^0x(?!0{64}$)[0-9a-f]{64}$/.test(q.commitment)) throw Error('observer_question_invalid');
  const body = JSON.stringify({ issuer: q.issuer, sequence: q.sequence, commitment: q.commitment });
  if (body.length > 512) throw Error('observer_question_invalid');
  return body;
}

export function issuerObserver(url: string | null | undefined, send: Fetch = fetch): IssuerObserver {
  const base = typeof url === 'string' ? url.trim().replace(/\/$/, '') : '';
  if (!base.startsWith('https://') || new URL(base).origin !== base) throw Error('observer_binding_invalid');
  const ask = async (name: 'observe' | 'observation', q: ObserverQuestion): Promise<unknown | null> => {
    try {
      const r = await send(base + '/v1/' + name, { method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'cache-control': 'no-store' },
        body: observerBody(q), signal: AbortSignal.timeout(25_000) });
      if (r.status !== 200 || r.redirected) return null;
      const text = await r.text();
      const value: unknown = text.length <= 16_384 ? JSON.parse(text) : null;
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch { return null; }
  };
  return { observe: (q) => ask('observe', q), observation: (q) => ask('observation', q) };
}
