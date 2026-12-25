// THE ESTATE'S PUBLIC STATUS SET, PUBLISHED BY THE CLOCK (Ring 0 spec 465 §6.2.0, §6.2.3). No Node host.
//
// After each scheduled tick the clock asks: is the set this Worker last published still the one for the journal's
// final head, and is it less than a day old? If so nothing is signed. Otherwise the three lists and the revision are
// built here, unsigned, and signed in ONE request to the estate station's publication process on the operator's host
// (apps/agent-runtime/src/issuer-publication-remote.ts): this Worker holds no key-service token for a list or a
// revision, and keeps the bytes only after every returned signature verifies against its pinned public key. They are
// kept here as PUBLIC BYTES. Every reader is then served those bytes: no request signs anything, reads the vault, or
// calls a key service.
//
// WHEN THE PUBLIC DOCUMENTS CHANGE. Only here, so only on the clock: when the head the chain carries moved (which the
// scheduled publication does once per period), or once a day to renew lists that are valid for two. An issuance never
// reaches this file, so the documents cannot show when a credential was created.
//
// WHAT IS KEPT is serving-plane (the Durable Object's storage): bytes any stranger may fetch, rebuilt from the vault
// and the chain by the next tick if wiped. Private histories, slots and the journal stay in the issuer vault.
import { parseStatusPath, statusListDue, statusListUrl } from '@ap-home/shared/estate-issuer-names';

export interface PublishedStatusSet {
  /** `eip155:<chain>:<issuer>`. */
  issuer: string;
  sequence: number;
  inventoryDigest: string;
  /** The three signed lists by their public address. */
  lists: Record<string, string>;
  /** The signed revision that binds the three lists to `sequence`. */
  revision: string;
  /** Unix milliseconds. */
  validFrom: number;
  validUntil: number;
}
export type ListPublicationState = 'published' | 'current' | 'not_enrolled';
export interface ListPublicationStatus { atMs: number; state: ListPublicationState | 'failed'; sequence?: number; error?: string }

export interface ListPublisherPorts {
  now(): number; // ms
  /** `eip155:<chain>:<issuer>` and the addresses a complete set has. */
  issuer: string;
  urls: readonly string[];
  /** The journal's final head as the publication sees it, or null (not enrolled, pending, no verified head). */
  current(): Promise<{ issuer: string; sequence: number; inventoryDigest: string } | null>;
  /** Build and sign one complete set for the current head. */
  publish(): Promise<{ lists: Record<string, string>; revision: string; validFrom: number; validUntil: number }>;
  store: { get(): Promise<PublishedStatusSet | undefined>; put(set: PublishedStatusSet): Promise<void> };
}

const complete = (set: PublishedStatusSet | undefined, issuer: string, urls: readonly string[]): set is PublishedStatusSet =>
  !!set && set.issuer === issuer && Number.isSafeInteger(set.sequence) && set.sequence >= 1 && typeof set.revision === 'string' && !!set.revision &&
  Number.isSafeInteger(set.validFrom) && Number.isSafeInteger(set.validUntil) && set.validUntil > set.validFrom &&
  !!set.lists && Object.keys(set.lists).length === urls.length && urls.every((u) => typeof set.lists[u] === 'string' && !!set.lists[u]);

export function createListPublisher(ports: ListPublisherPorts) {
  const { now, issuer, urls, store } = ports;
  return {
    /** The clock's step after a tick. Signs only when the head moved or the kept set is due. */
    async run(): Promise<{ state: ListPublicationState; sequence?: number }> {
      const head = await ports.current();
      if (!head || head.issuer !== issuer) return { state: 'not_enrolled' };
      const kept = await store.get();
      if (complete(kept, issuer, urls)) {
        // The serving plane never runs ahead of the journal, and one sequence has one inventory.
        if (kept.sequence > head.sequence || (kept.sequence === head.sequence && kept.inventoryDigest !== head.inventoryDigest)) throw Error('published_set_conflict');
        if (kept.sequence === head.sequence && !statusListDue(kept, now()) && kept.validFrom <= now()) return { state: 'current', sequence: kept.sequence };
      }
      const made = await ports.publish();
      const set: PublishedStatusSet = { issuer, sequence: head.sequence, inventoryDigest: head.inventoryDigest, lists: made.lists, revision: made.revision, validFrom: made.validFrom, validUntil: made.validUntil };
      if (!complete(set, issuer, urls)) throw Error('published_set_incomplete');
      // The head this set was signed for is still the head.
      const after = await ports.current();
      if (!after || after.sequence !== head.sequence || after.inventoryDigest !== head.inventoryDigest) throw Error('published_set_superseded');
      await store.put(set);
      return { state: 'published', sequence: set.sequence };
    },
  };
}

/** The addresses of a complete set for an issuer: revocation and suspension for the JOSE facet, token for SD-JWT. */
export function statusSetUrls(homeOrigin: string, facets: readonly [string, string]): string[] {
  return [statusListUrl(homeOrigin, facets[0], 'revocation'), statusListUrl(homeOrigin, facets[0], 'suspension'), statusListUrl(homeOrigin, facets[1], 'token')];
}

// ── serving ───────────────────────────────────────────────────────────────────────────────────────────────

/** How long a reader or a cache may keep one answer. Far below a list's 48 hours, and short enough that a new head's
 *  set replaces the old one everywhere within a minute. */
export const PUBLISHED_MAX_AGE_SECONDS = 60;

export interface ServedStatus { status: number; body: string; contentType: string; cacheSeconds?: number }
const refusal = (status: number, error: string): ServedStatus => ({ status, body: JSON.stringify({ error }), contentType: 'application/json' });

/**
 * One public status document from the kept set. `path` is `/status/revision` or `/status/<keyId>/<purpose>/0`.
 * Pure: the kept bytes or a refusal. A set past its validity is never served; a set is never extended.
 */
export function servePublishedStatus(set: PublishedStatusSet | null | undefined, input: { issuer: string; homeOrigin: string; path: string; nowMs: number }): ServedStatus {
  const { issuer, homeOrigin, path, nowMs } = input;
  const revision = path === '/status/revision';
  const p = revision ? null : parseStatusPath(path);
  if (!revision && (!p || p.n !== 0)) return refusal(404, 'not_found');
  if (!set || set.issuer !== issuer || !Number.isSafeInteger(nowMs) || nowMs < set.validFrom || nowMs >= set.validUntil) return refusal(503, 'status_not_published');
  const cacheSeconds = Math.max(0, Math.min(PUBLISHED_MAX_AGE_SECONDS, Math.floor((set.validUntil - nowMs) / 1000)));
  if (revision) return { status: 200, body: set.revision, contentType: 'application/ap-status-revision+jwt', cacheSeconds };
  const body = set.lists[statusListUrl(homeOrigin, p!.keyId, p!.purpose, 0)];
  if (typeof body !== 'string' || !body) return refusal(404, 'not_found');
  return { status: 200, body, contentType: p!.purpose === 'token' ? 'application/statuslist+jwt' : 'application/vc+jwt', cacheSeconds };
}
