// VL-W3 — in-isolate DEK-unwrap cache (vault-read latency).
//
// Every vault read decrypts its per-record DEK by calling the owner's GCP Cloud KMS KEK
// (`decryptSessionDataKey` → cross-cloud KMS `:decrypt`, ~50-150ms + rate-limited). That KMS
// round-trip DOMINATES read latency and is the pressure behind the "reads back empty" flakes. A
// record's wrapped DEK + KEK version are IMMUTABLE until the record is rewritten, so the unwrap
// result is safely memoizable: cache (keyId + keyVersion + wrappedDek + aad) → plaintext DEK,
// short-TTL + per-isolate + NEVER persisted. Repeat reads then skip KMS entirely — the 5s inbox
// poll re-reading the same bodies, and demo-gs re-hydrations re-reading the same records.
//
// Security: this sits DOWNSTREAM of the per-op vault-key authorization gate — `authorizePersonVaultOp`
// runs its ERC-1271 verify BEFORE any decrypt, so a cached DEK can NEVER be reached for a revoked or
// unauthorized owner. The DEK already lives in isolate RAM transiently during every decrypt; caching
// only extends its lifetime within the SAME isolate (dies with it), keyed so no cross-owner reuse is
// possible (keyId is the per-owner KEK ref; aad binds owner+resource+classification). The short TTL
// bounds the window in which a just-disabled KEK could still decrypt via cache. No cross-isolate or
// persisted store, ever.
import type { DekWrapper } from '@agenticprimitives/vault';

/** Unwraps in progress, by the same key the cache uses. */
type Unwraps = Map<string, Promise<Uint8Array>>;

interface Entry {
  dek: Uint8Array;
  exp: number;
}
const CACHE = new Map<string, Entry>();
const TTL_MS = 60_000;
/** Entries, not bytes: about 400 bytes each. One pass over an issuer's records opens two per credential. */
const MAX = 4096;

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

/**
 * Wrap a {@link DekWrapper} so `decryptSessionDataKey` (the KMS unwrap) is memoized in-isolate.
 * `generateSessionDataKey` (a FRESH DEK per write) is passed straight through — never cached.
 * A returned buffer is always a copy, so a caller can never mutate the cached DEK.
 */
export function cachingDekWrapper(inner: DekWrapper, running: Unwraps = new Map()): DekWrapper {
  return {
    generateSessionDataKey: (input) => inner.generateSessionDataKey(input),
    async decryptSessionDataKey(input) {
      const now = Date.now();
      const key = `${input.keyId}\n${input.keyVersion}\n${b64(input.encryptedDataKey)}\n${JSON.stringify(input.aadContext)}`;
      const hit = CACHE.get(key);
      if (hit && hit.exp > now) return hit.dek.slice();
      // Reads of one record at the same moment share one unwrap. It is shared only where `running` is: one opened
      // vault, or one request (`FreshKeys`), never two requests. A failure is every sharer's: nothing is kept of it.
      const asked = running.get(key) ?? inner.decryptSessionDataKey(input);
      running.set(key, asked);
      let dek: Uint8Array;
      try { dek = await asked; } finally { running.delete(key); }
      // The oldest goes first. Emptying the whole cache here made a pass over more records than it holds throw away the
      // keys it had just opened.
      while (CACHE.size >= MAX) CACHE.delete(CACHE.keys().next().value!);
      CACHE.set(key, { dek: dek.slice(), exp: now + TTL_MS });
      return dek.slice();
    },
  };
}

/** The wrap context `sealEnvelope` binds a data key to. If it ever binds another, the key made ahead is not used. */
const WRAP_PROFILE = 'agentic-delegated-vault-v1';

type FreshKey = Awaited<ReturnType<DekWrapper['generateSessionDataKey']>>;
const said = (keyRef: string, ctx: unknown) =>
  JSON.stringify([keyRef, ...Object.entries((ctx ?? {}) as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))]);

/**
 * Fresh data keys asked for before their writes, for ONE request (spec 466 L38, L51). A key is random, opens nothing
 * that exists, and is bound to one owner, record and key-encryption key. It is given once, to the first seal bound to
 * exactly those; any other seal gets its own. A key never used is dropped with the request.
 */
export class FreshKeys {
  /** This request's unwraps in progress (`cachingDekWrapper`). */
  readonly unwraps: Unwraps = new Map();
  readonly #made = new Map<string, Promise<FreshKey>[]>();
  prepare(inner: DekWrapper, keyRef: string, to: { owner: string; resource: string; classification: string }): void {
    const aadContext = { ...to, owner: to.owner.toLowerCase(), profile: WRAP_PROFILE };
    const made = inner.generateSessionDataKey({ aadContext });
    made.catch(() => undefined);
    const key = said(keyRef, aadContext), waiting = this.#made.get(key);
    if (waiting) waiting.push(made); else this.#made.set(key, [made]);
  }
  over(inner: DekWrapper, keyRef: string): DekWrapper {
    return {
      decryptSessionDataKey: (input) => inner.decryptSessionDataKey(input),
      generateSessionDataKey: (input) => this.#made.get(said(keyRef, input.aadContext))?.shift() ?? inner.generateSessionDataKey(input),
    };
  }
}
