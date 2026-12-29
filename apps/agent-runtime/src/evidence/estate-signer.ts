// THE ESTATE'S SIGNER, the decision (Ring 0 spec 465 §6.2.3, the direct arrangement; decision register K44, K56).
//
// The estate station was two processes on the operator's host (estate-server.ts on 8791, estate-publication-server.ts
// on 8799), because the shared key service could not sign the status purposes. It can now. This module is the SAME
// two checkers (estate-evidence-broker.ts `createEstateEvidenceBroker`, estate-publication-broker.ts
// `createEstatePublication` and `createAccreditorLists`), unchanged, over ports a Worker has:
//
//   the key service      the shared one, asked directly with THIS Worker's three caller tokens. Each caller is bound
//                        at the key service to one signing purpose and to this estate's key purposes:
//                          issue      ES256_ISSUE_SHA256, the vc+jwt facet key, evidence required
//                          status     ES256_STATUS_SHA256, the two facet keys (the key service reads the list itself)
//                          revision   ES256_STATUS_REVISION_SHA256, the publication key and nothing else
//   the evidence         the key service's release signer (release-signer.ts), over a private binding, under this
//                        Worker's own token. It writes evidence only for this estate's facet and tenant.
//   the chain            this Worker's own reader, at the town's verified head (operator-chain.ts).
//   the ledger           SQLite in this Worker's one Durable Object: synchronous, as the checkers require.
//
// WHO CAN CAUSE A SIGNATURE. Unchanged in kind. The runtime, the vault, the approver and the authority Worker hold no
// caller for an issuing, list or revision key and no token for the release signer. This Worker is asked by exactly
// two callers (the authority Worker for an issue, the vault for a publication) and re-checks each request from its
// own pins: the badge, custody or the mailbox receipt, the standing wire and the approver's own signature on the
// child; the head's commitment on chain, the list addresses, the revision's bytes, its own sequence ledger.
//
// WHAT CHANGED. This party runs on Cloudflare, in the operator's account, and no longer on the operator's host; and
// the evidence keys are the release signer's secrets, no longer keys a managed identity signs with. A person who can
// deploy every Worker of the account can now cause a signature without the operator's host.
//
// SERVING PLANE (ADR-0055). The ledger holds spent children and operations, spent receipt ids, the last revision's
// sequence and counters. Wiped, a child inside its 300 seconds could be asked once more for the SAME credential, and
// a revision is still held to the sequence the chain carries. A rebuild, not a loss.
import { z } from 'zod';
import type { Address, Hex } from 'viem';
import { createAkcsEs256Signer, loadSecret, staticTokenProvider } from '@agenticprimitives/key-custody';
import { ESTATE_SIGNER_ORIGIN, ESTATE_SIGNER_PATHS } from '../issuer-publication-stations.js';
import { createEstateEvidenceBroker, estateEvidencePins, type EstateEvidenceBrokerPorts } from './estate-evidence-broker.js';
import {
  accreditorListsConfig, createAccreditorLists, createEstatePublication, estatePublicationKeys,
  ledgerAllows, revisionBrokerPins, type AccreditorListsConfig, type EstatePublicationKeys, type EstatePublicationPorts, type RevisionBrokerPins,
} from './estate-publication-broker.js';
import type { releaseClient } from './release-signer.js';
import { stageClock, untimed, type StageClock } from './stage-clock.js';

export { ESTATE_SIGNER_ORIGIN, ESTATE_SIGNER_PATHS };

// ── the configuration (`SIGNER_CONFIG`, all public) ───────────────────────────────────────────────────────

const window = z.strictObject({ tokenHash: z.string().regex(/^[0-9a-f]{64}$/), validFrom: z.number().int().positive(), expiresAt: z.number().int().positive() })
  .refine((c) => c.validFrom < c.expiresAt && c.expiresAt < 1e11);
const file = z.strictObject({
  /** The shared key service, as every Worker of the estate names it. */
  kms: z.strictObject({ baseUrl: z.url({ protocol: /^https$/ }).refine((u) => new URL(u).origin === u) }),
  /** Who may ask, by route, each in its own window (Unix seconds): the authority Worker, the vault, and each
   *  accreditor status Worker. One token answers for one route. */
  callers: z.strictObject({ issue: window, publication: window, accreditors: z.array(window).max(8).optional() }),
  /** `estateEvidencePins` less `baseUrl`: the issue checker's pins, with the tenant and no managed key. */
  issue: z.unknown(),
  /** The publication checker's `pins` and `keys`, as the station's publication.json names them. */
  publication: z.strictObject({ pins: z.unknown(), keys: z.unknown() }),
  accreditors: z.unknown().optional(),
});
export interface EstateSignerConfig {
  kms: { baseUrl: string };
  callers: { issue: z.infer<typeof window>; publication: z.infer<typeof window>; accreditors: z.infer<typeof window>[] };
  issue: z.infer<typeof estateEvidencePins>;
  publication: { pins: RevisionBrokerPins; keys: EstatePublicationKeys };
  accreditors?: AccreditorListsConfig;
}

/** `issue.sharedBadge`: the badge values every type has in common (the estate, its Home, its key), stated once. A Worker
 *  variable holds 5 KB, and an estate with several types repeats them in each. A type may not restate one of them. */
function spreadBadge(issue: Record<string, unknown>): Record<string, unknown> {
  const { sharedBadge, ...rest } = issue;
  if (sharedBadge === undefined) return issue;
  const shared = z.record(z.string(), z.unknown()).parse(sharedBadge), types = z.array(z.looseObject({ badge: z.record(z.string(), z.unknown()) })).parse(rest.types);
  if (types.some((t) => Object.keys(shared).some((k) => Object.hasOwn(t.badge, k)))) throw Error('restated');
  return { ...rest, types: types.map((t) => ({ ...t, badge: { ...shared, ...t.badge } })) };
}
/** Parse `SIGNER_CONFIG`. Throws `estate_signer_not_configured`. */
export function estateSignerConfig(text: string | undefined): EstateSignerConfig {
  const bad = (): never => { throw Error('estate_signer_not_configured'); };
  try {
    const c = file.parse(JSON.parse(text ?? ''));
    // The issue pins name no key service of their own: there is one, this Worker's.
    if (!c.issue || typeof c.issue !== 'object' || 'baseUrl' in c.issue) return bad();
    const issue = estateEvidencePins.parse({ ...spreadBadge(c.issue as Record<string, unknown>), baseUrl: c.kms.baseUrl });
    const pins = revisionBrokerPins(c.publication.pins), keys = estatePublicationKeys(c.publication.keys, pins);
    const accreditors = c.accreditors === undefined ? undefined : accreditorListsConfig(c.accreditors, pins.estate);
    const [, , issuer] = pins.issuer.split(':');
    const tokens = [c.callers.issue, c.callers.publication, ...(c.callers.accreditors ?? [])].map((k) => k.tokenHash);
    // One estate, one issuer, one tenant, in both halves; the direct arrangement names its tenant and has no managed
    // key; the JOSE list key is the issuing key; no two callers share a token; accreditors are another tenant's keys.
    if (issue.estate !== pins.estate || issue.subject !== issuer || issue.chainId !== pins.chainId || !issue.tenantId || issue.tenantId !== pins.tenantId ||
        'managed' in issue.evidence || issue.keyId !== pins.lists[0] || issue.types.some((t) => t.akcsKeyId !== keys.lists[0].akcsKeyId) ||
        issue.evidence.issuer === pins.evidence.issuer || issue.evidence.audience === pins.evidence.audience ||
        new Set(tokens).size !== tokens.length || !!accreditors !== !!c.callers.accreditors?.length ||
        (accreditors && (accreditors.tenant === pins.tenantId || accreditors.entries.some((e) => [pins.keyId, keys.lists[0].akcsKeyId, keys.lists[1].akcsKeyId].includes(e.keyId))))) return bad();
    return { kms: c.kms, callers: { issue: c.callers.issue, publication: c.callers.publication, accreditors: c.callers.accreditors ?? [] }, issue, publication: { pins, keys }, ...(accreditors ? { accreditors } : {}) };
  } catch { return bad(); }
}

// ── the ledger, over one Durable Object's SQLite ──────────────────────────────────────────────────────────

/** `DurableObjectState.storage.sql`: synchronous. Nothing here awaits, so each method is one atomic step. */
export interface SignerSql { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] } }
const RETENTION_S = 24 * 60 * 60;

export function signerLedger(sql: SignerSql, estate: string, now: () => number = () => Math.floor(Date.now() / 1000)) {
  sql.exec('CREATE TABLE IF NOT EXISTS revisions (estate TEXT NOT NULL, sequence INTEGER NOT NULL, issued_at INTEGER NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS attempts (kind TEXT NOT NULL, at INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS spent (key TEXT PRIMARY KEY, until INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS bound (key TEXT PRIMARY KEY, value TEXT NOT NULL, until INTEGER NOT NULL)');
  const one = (query: string, ...b: unknown[]) => sql.exec(query, ...b).toArray()[0];
  return {
    /** The revision ledger's rule (estate-publication-broker.ts `ledgerAllows`): the sequence never goes down. */
    advance(entry: { sequence: number; issuedAt: number; digest: string; at: number; maxPerHour: number }): boolean {
      const row = one('SELECT sequence, issued_at FROM revisions WHERE estate = ? ORDER BY sequence DESC, issued_at DESC LIMIT 1', estate);
      const n = Number(one('SELECT COUNT(*) AS n FROM revisions WHERE estate = ? AND at > ?', estate, entry.at - 3600)?.n ?? 0);
      if (!ledgerAllows(row ? { sequence: Number(row.sequence), issuedAt: Number(row.issued_at) } : null, n, entry)) return false;
      sql.exec('INSERT INTO revisions (estate, sequence, issued_at, digest, at) VALUES (?,?,?,?,?)', estate, entry.sequence, entry.issuedAt, entry.digest, entry.at);
      return true;
    },
    /** One request about to be asked of the key service, counted before it is asked. */
    attempt(kind: string, at: number, maxPerHour: number): boolean {
      const scoped = estate + ':' + kind;
      if (Number(one('SELECT COUNT(*) AS n FROM attempts WHERE kind = ? AND at > ?', scoped, at - 3600)?.n ?? 0) >= maxPerHour) return false;
      sql.exec('DELETE FROM attempts WHERE at <= ?', at - 2 * 3600);
      sql.exec('INSERT INTO attempts (kind, at) VALUES (?,?)', scoped, at);
      return true;
    },
    /** Spend every key, or none (ledger.ts `consume`). */
    consume(...keys: string[]): boolean {
      const at = now();
      if (!keys.length || keys.length > 8 || new Set(keys).size !== keys.length || keys.some((k) => typeof k !== 'string' || !k || k.length > 512)) return false;
      sql.exec('DELETE FROM spent WHERE until <= ?', at);
      if (keys.some((k) => one('SELECT 1 AS n FROM spent WHERE key = ?', k))) return false;
      for (const k of keys) sql.exec('INSERT INTO spent (key, until) VALUES (?,?)', k, at + RETENTION_S);
      return true;
    },
    /** First value wins (name-broker.ts `issueBindings`): a mailbox receipt is spent for one issuance. */
    bind(key: string, value: string): boolean {
      const at = now();
      if (typeof key !== 'string' || !key || key.length > 512 || typeof value !== 'string' || value.length > 512) return false;
      sql.exec('DELETE FROM bound WHERE until <= ?', at);
      const held = one('SELECT value FROM bound WHERE key = ?', key);
      if (held) return held.value === value;
      sql.exec('INSERT INTO bound (key, value, until) VALUES (?,?,?)', key, value, at + RETENTION_S);
      return true;
    },
  };
}
export type SignerLedger = ReturnType<typeof signerLedger>;

// ── the key service, asked directly ───────────────────────────────────────────────────────────────────────

export interface SignerTokens { issue: string; status: string; revision: string; accreditor?: string }
type Purpose = 'ES256_ISSUE_SHA256' | 'ES256_STATUS_SHA256' | 'ES256_STATUS_REVISION_SHA256';

/** One signature at the shared key service: raw `r || s`. No retry. `evidence` only for an issue or a revision. */
export type KeyServiceSign = (ask: { tenantId: string; caller: keyof SignerTokens; keyId: string; purpose: Purpose; message: Uint8Array;
  evidence?: { audience: string; evidenceToken: string } }) => Promise<Uint8Array>;

export function keyServiceSigner(baseUrl: string, tokens: SignerTokens, send?: typeof fetch): KeyServiceSign {
  for (const [name, token] of Object.entries(tokens)) if (token !== undefined && (typeof token !== 'string' || !/^[\w.-]{32,4096}$/.test(token))) throw Error('estate_signer_not_configured:' + name.replace(/[^a-z]/g, ''));
  // One signer per tenant, caller, key and purpose, made once: its public key is read from the key service a single
  // time. The evidence is handed to the signer for the one signature in flight; signatures are asked one at a time.
  const made = new Map<string, ReturnType<typeof createAkcsEs256Signer>>();
  let inFlight: { audience: string; evidenceToken: string } | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  return (ask) => {
    const run = queue.then(async () => {
      const token = tokens[ask.caller];
      if (!token) throw Error('estate_signer_not_configured');
      const name = [ask.tenantId, ask.caller, ask.keyId, ask.purpose].join(' ');
      let signer = made.get(name);
      if (!signer) {
        signer = createAkcsEs256Signer({ baseUrl, tenantId: ask.tenantId, tokenProvider: staticTokenProvider(loadSecret<'akcs-token'>(token)),
          acceptedProtectionLevels: ['CVM_WRAPPED' as const, 'CVM_DERIVED' as const], maxRetries: 0, timeoutMs: 7000, ...(send ? { fetch: send } : {}) },
        { keyId: ask.keyId, signingPurpose: ask.purpose, ...(ask.purpose === 'ES256_STATUS_SHA256' ? {} : { evidence: async () => { if (!inFlight) throw Error('no evidence'); return inFlight; } }) });
        made.set(name, signer);
        signer.catch(() => made.delete(name));
      }
      if ((ask.purpose === 'ES256_STATUS_SHA256') === !!ask.evidence) throw Error('estate_signer_refused');
      inFlight = ask.evidence;
      try { return await (await signer).sign(ask.message); } finally { inFlight = undefined; }
    });
    queue = run.catch(() => undefined);
    return run;
  };
}

// ── the station, composed ─────────────────────────────────────────────────────────────────────────────────

export interface EstateSignerPorts {
  /** Milliseconds. */
  now(): number;
  ledger: SignerLedger;
  sign: KeyServiceSign;
  release: ReturnType<typeof releaseClient>;
  /** This Worker's own read of custody at a verified head (operator-chain.ts `custodyAtVerifiedHead`). */
  custodies: NonNullable<EstateEvidenceBrokerPorts['custodies']>;
  reserved?: EstateEvidenceBrokerPorts['reserved'];
  ownsName?: EstateEvidenceBrokerPorts['ownsName'];
  /** This Worker's own read of the issuer's status commitment at a verified head, by block hash. */
  readCommitment(input: { resolver: Address; issuer: Address; predicate: Hex }): Promise<Hex>;
}

export const STATUS_READ = [{ type: 'function', name: 'getBytes32Property', stateMutability: 'view', inputs: [{ name: 'subject', type: 'address' }, { name: 'predicate', type: 'bytes32' }], outputs: [{ type: 'bytes32' }] }] as const;

async function sha256Hex(text: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const same = (a: string, b: string) => { let d = a.length ^ b.length; for (let i = 0; i < Math.min(a.length, b.length); i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };

/**
 * The estate's signer: one `fetch` over its three routes (`ESTATE_SIGNER_PATHS`) at `ESTATE_SIGNER_ORIGIN`. A token answers for its
 * own route only, while its window is live. Answers are the station's own: 200 with the signature(s), 403 with one
 * fixed word, 503 when a publication could not be had this tick.
 */
export function createEstateSigner(config: EstateSignerConfig, ports: EstateSignerPorts) {
  const { pins, keys } = config.publication;
  const [, , issuer] = pins.issuer.split(':') as [string, string, Address];
  const seconds = () => Math.floor(ports.now() / 1000);
  const issue = createEstateEvidenceBroker(config.issue, {
    now: ports.now, consume: ports.ledger.consume, bind: ports.ledger.bind, custodies: ports.custodies, authority: ports.release.authority,
    ...(ports.reserved ? { reserved: ports.reserved } : {}), ...(ports.ownsName ? { ownsName: ports.ownsName } : {}),
    issue: ({ tenantId, keyId, bytes, evidenceToken, audience }) => ports.sign({ tenantId, caller: 'issue', keyId, purpose: 'ES256_ISSUE_SHA256', message: bytes, evidence: { audience, evidenceToken } }),
  });
  const publicationPorts: EstatePublicationPorts = {
    now: ports.now, ledger: ports.ledger, approve: ports.release.approve,
    readCommitment: () => ports.readCommitment({ resolver: pins.resolver, issuer, predicate: pins.predicate }),
    sign: ({ role, keyId, purpose, message, evidence }) => ports.sign({ tenantId: pins.tenantId, caller: role === 'publication' ? 'revision' : 'status', keyId, purpose, message, ...(evidence ? { evidence } : {}) }),
  };
  const publishOnce = createEstatePublication(pins, keys, publicationPorts);
  // One publication at a time: the callers' minute at the key service is single.
  let queue: Promise<unknown> = Promise.resolve();
  const publish = (body: unknown) => { const run = queue.then(() => publishOnce(body)); queue = run.catch(() => undefined); return run; };
  const accreditor = config.accreditors ? createAccreditorLists(config.accreditors, { now: ports.now, ledger: ports.ledger,
    sign: ({ tenant, keyId, message }) => ports.sign({ tenantId: tenant, caller: 'accreditor', keyId, purpose: 'ES256_STATUS_SHA256', message }) }) : undefined;

  const routes: Record<string, { callers: readonly { tokenHash: string; validFrom: number; expiresAt: number }[]; limit: number; refusal: string; answer?: (body: unknown, until: number, stages: StageClock) => Promise<unknown> }> = {
    [ESTATE_SIGNER_PATHS.issue]: { callers: [config.callers.issue], limit: 96 * 1024, refusal: 'approval_unavailable', answer: (body, until, stages) => issue(body, until * 1000, stages) },
    [ESTATE_SIGNER_PATHS.publish]: { callers: [config.callers.publication], limit: 1024 * 1024, refusal: 'publication_refused', answer: (body) => publish(body) },
    [ESTATE_SIGNER_PATHS.accreditorList]: { callers: config.callers.accreditors, limit: 512 * 1024, refusal: 'publication_refused', ...(accreditor ? { answer: (body: unknown) => accreditor(body) } : {}) },
  };
  const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
  return async function fetch(request: Request): Promise<Response> {
    const path = request.url.startsWith(ESTATE_SIGNER_ORIGIN + '/') ? request.url.slice(ESTATE_SIGNER_ORIGIN.length) : '';
    const route = routes[path];
    // An issue is timed by stage. The other two routes are a publication's, not a credential's.
    const stages = path === ESTATE_SIGNER_PATHS.issue ? stageClock('signer') : untimed;
    let ok = false;
    try {
      const token = /^Bearer ([\w-]{43,256})$/.exec(request.headers.get('x-ap-authorization') ?? '')?.[1];
      if (request.method !== 'POST' || !route?.answer || !token || !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '') ||
          ['authorization', 'cookie', 'origin', 'sec-fetch-site'].some((name) => request.headers.has(name))) throw Error('refused');
      const seen = await sha256Hex(token), at = seconds();
      const matched = route.callers.filter((k) => same(seen, k.tokenHash));
      if (matched.length !== 1 || matched[0]!.validFrom > at || matched[0]!.expiresAt <= at) throw Error('refused');
      const text = await request.text();
      if (text.length > route.limit) throw Error('refused');
      const answer = await route.answer(JSON.parse(text), matched[0]!.expiresAt, stages);
      ok = true;
      return Response.json(answer, { headers });
    } catch (e) {
      const said = e instanceof Error ? e.message : '';
      const unavailable = said === 'publication_unavailable';
      // The log gets the route and a fixed word. No request, credential, wire, token or upstream text.
      console.warn(JSON.stringify({ kind: 'estate_signer_refused', route: route ? path : 'unknown', ...(/^[a-z][a-z0-9_]{0,63}$/.test(said) ? { error: said } : {}) }));
      if (said === 'publication_limit') return Response.json({ error: said }, { status: 429, headers });
      return Response.json({ error: unavailable ? 'publication_unavailable' : route?.refusal ?? 'refused' }, { status: unavailable ? 503 : 403, headers });
    } finally {
      stages.end(ok);
    }
  };
}
