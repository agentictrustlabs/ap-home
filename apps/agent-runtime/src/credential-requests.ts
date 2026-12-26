// CREDENTIAL REQUESTS TO A PERSON'S AGENT (Ring 0 spec 467 §1, §5).
//
// Another agent sends an A2A message naming a signed OpenID4VP request. This runtime fetches it, checks that the
// verifier it names signed it, and leaves it for the person. It answers the message the same way whatever it found.
// The person sees the verifier's proved address and what would be shown, and approves with a signature or says no.
// The presenter Worker judges that signature and signs the presentations; this runtime sends them to the verifier.
//
// Requests are kept ten minutes in the person's own object, never in her vault: a lost one is asked again.
import { OID4VP_EXTENSION_URI, didWebHost, oid4vpCardExtension, openRequest, sendDeclined, sendPresentations,
  type AuthorizationRequestRef, type CredentialRequest, type DidDocument, type FetchPort, type ReadPorts } from '@ap-federation/credential-request';
import { ESTATE_CREDENTIAL_ROWS, type EstateCredentialTypeRow } from './estate-credential-types.js';
import { credentialEnd } from './federated-credentials.js';
import { isPrivateHost } from './web-read.js';

export const CREDENTIAL_REQUEST_REPLY = 'The person this agent acts for is being asked. An answer, if there is one, goes to the address in your signed request.';
const PRESENTER_URL = 'https://credential-presenter.internal/v1/present';

// ── the waiting list, in the person's object ──
export interface WaitingRequest { id: string; request: CredentialRequest }
export type WaitingCall = { action: 'admit' } | { action: 'put'; request: CredentialRequest } | { action: 'list' } | { action: 'read' | 'drop'; id: string };
export interface WaitingAnswer { admitted?: boolean; waiting?: WaitingRequest[] }
interface Kv { get<T>(k: string): Promise<T | undefined>; put(k: string, v: unknown): Promise<void> }
const KEY = 'holder.credential.requests';
const WAITING_MAX = 8, OPENINGS_MAX = 20, WINDOW_S = 600;

/** One small document: what is waiting, and when messages were last admitted. Expired entries go on every call. */
export async function waitingRequests(store: Kv, call: WaitingCall, now: number): Promise<WaitingAnswer> {
  const held = await store.get<{ waiting: WaitingRequest[]; opened: number[] }>(KEY) ?? { waiting: [], opened: [] };
  const waiting = held.waiting.filter((w) => w.request.expiresAt > now), opened = held.opened.filter((t) => t > now - WINDOW_S);
  const keep = (w: WaitingRequest[], o = opened) => store.put(KEY, { waiting: w, opened: o });
  switch (call.action) {
    // A stranger's message makes this runtime fetch an address the stranger chose. So many in ten minutes, and no more.
    case 'admit': if (opened.length >= OPENINGS_MAX) return { admitted: false }; await keep(waiting, [...opened, now]); return { admitted: true };
    case 'put': {
      // One per verifier, the latest; and a crowd of verifiers never pushes out what is already waiting.
      const others = waiting.filter((w) => w.request.did !== call.request.did);
      if (others.length >= WAITING_MAX) return { admitted: false };
      await keep([...others, { id: crypto.randomUUID(), request: call.request }]);
      return { admitted: true };
    }
    case 'list': return { waiting };
    case 'read': return { waiting: waiting.filter((w) => w.id === call.id) };
    case 'drop': await keep(waiting.filter((w) => w.id !== call.id)); return {};
    default: throw Error('invalid_action');
  }
}

// ── reaching a verifier ──
const VERIFIER_TIMEOUT_MS = 8_000, VERIFIER_BYTES = 64 * 1024;
/** Public https only, no redirect followed, a short wait and a small answer. */
export function publicVerifierPorts(f: typeof fetch = fetch): ReadPorts {
  const get: FetchPort['fetch'] = async (address, init) => {
    const url = new URL(address);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || isPrivateHost(url.hostname)) throw Error('verifier_not_public');
    const r = await f(url.toString(), { ...init, redirect: 'manual', signal: AbortSignal.timeout(VERIFIER_TIMEOUT_MS) });
    const reader = r.body?.getReader(), parts: Uint8Array[] = [];
    for (let size = 0; reader;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > VERIFIER_BYTES) { await reader.cancel().catch(() => undefined); throw Error('verifier_answer_too_large'); }
      parts.push(value);
    }
    return new Response([204, 304].includes(r.status) || r.status < 200 ? null : Buffer.concat(parts), { status: r.status < 200 ? 502 : r.status });
  };
  return {
    now: () => Math.floor(Date.now() / 1000), fetch: get,
    async resolveDid(did) {
      const host = didWebHost(did);
      if (!host) throw Error('verifier_unknown');
      const path = did.split(':').slice(3);
      const r = await get(`https://${host}/${path.length ? path.join('/') : '.well-known'}/did.json`, { method: 'GET', headers: { accept: 'application/did+json, application/json' } });
      if (r.status !== 200) throw Error('verifier_unknown');
      return await r.json() as DidDocument;
    },
  };
}

type Ports = ReadPorts & { waiting(call: WaitingCall): Promise<WaitingAnswer> };
/** A message arrived: read what it names and leave it for the person, or drop it. */
export async function receiveCredentialRequest(ref: AuthorizationRequestRef, ports: Ports): Promise<boolean> {
  if ((await ports.waiting({ action: 'admit' })).admitted !== true) return false;
  const read = await openRequest(ref, ports);
  if (!read.ok) { console.warn(JSON.stringify({ kind: 'credential_request_refused', reason: read.reason })); return false; }
  return (await ports.waiting({ action: 'put', request: read.request })).admitted === true;
}
/** The agent's card says it takes these requests, where it does. */
export function withCredentialRequests<C extends { capabilities?: { extensions?: unknown[] } }>(card: C, on: boolean): C {
  const now = card.capabilities?.extensions ?? [];
  if (!on || now.some((e) => (e as { uri?: string }).uri === OID4VP_EXTENSION_URI)) return card;
  return { ...card, capabilities: { ...card.capabilities, extensions: [...now, oid4vpCardExtension()] } };
}

// ── what she holds ──
/** The held `vc+jwt` of each type asked for that has not expired. A type nobody here issues is simply not held. */
export async function heldCredentials(typeIds: readonly string[], nameTypeId: string | undefined, vault: {
  estate(row: EstateCredentialTypeRow): Promise<unknown>; federated(): Promise<unknown>;
}, nowMs = Date.now()): Promise<Record<string, string>> {
  const found = await Promise.all([...new Set(typeIds)].map(async (typeId): Promise<[string, unknown]> => {
    const row = ESTATE_CREDENTIAL_ROWS.find((r) => r.typeId === typeId);
    if (row) return [typeId, (await vault.estate(row) as { held?: { credential?: unknown } } | null)?.held?.credential];
    if (typeId === nameTypeId) return [typeId, (await vault.federated() as { NameRegistered?: { held?: { credential?: unknown } } } | null)?.NameRegistered?.held?.credential];
    return [typeId, undefined];
  }));
  return Object.fromEntries(found.filter((f): f is [string, string] => {
    const end = typeof f[1] === 'string' ? credentialEnd(f[1]) : undefined;
    return end !== undefined && Date.parse(end) > nowMs;
  }));
}

// ── settings ──
export interface PresentationEnv {
  /** Data: `{ actor, publicKeyJwk }`. Absent: this estate's agents take no credential requests. */
  CREDENTIAL_PRESENTATION?: string;
  FEDERATED_CREDENTIALS_PROFILE?: string;
  CREDENTIAL_PRESENTER?: { fetch(request: Request): Promise<Response> };
  /** Secret: this runtime's own token at the presenter. */
  CREDENTIAL_PRESENTER_TOKEN?: string;
}
export interface PresentationSettings { actor: string; publicKeyJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string }; nameTypeId?: string }
/** Null unless every part is there. */
export function presentationSettings(env: PresentationEnv): PresentationSettings | null {
  if (!env.CREDENTIAL_PRESENTATION || !env.CREDENTIAL_PRESENTER || !env.CREDENTIAL_PRESENTER_TOKEN?.trim()) return null;
  const { actor, publicKeyJwk } = JSON.parse(env.CREDENTIAL_PRESENTATION) as PresentationSettings;
  if (!/^0x[0-9a-f]{40}$/.test(actor) || publicKeyJwk?.crv !== 'P-256') throw Error('presentation_not_configured');
  const nameTypeId = env.FEDERATED_CREDENTIALS_PROFILE
    ? (JSON.parse(env.FEDERATED_CREDENTIALS_PROFILE) as { profiles?: { NameRegistered?: { typeId?: string } } }).profiles?.NameRegistered?.typeId : undefined;
  return { actor, publicKeyJwk, ...(nameTypeId ? { nameTypeId } : {}) };
}
export type Present = (order: Record<string, unknown>) => Promise<Record<string, string> | { refused: string }>;
/** The presenter Worker. Its refusals are its own words; no answer at all is a failure. */
export const presenterClient = (env: PresentationEnv): Present => async (order) => {
  const r = await env.CREDENTIAL_PRESENTER!.fetch(new Request(PRESENTER_URL, { method: 'POST', signal: AbortSignal.timeout(25_000),
    headers: { authorization: 'Bearer ' + env.CREDENTIAL_PRESENTER_TOKEN!.trim(), 'content-type': 'application/json' }, body: JSON.stringify(order) }));
  const out = await r.json().catch(() => null) as { presentations?: Record<string, string>; error?: string } | null;
  if (r.status === 200 && out?.presentations) return out.presentations;
  if (r.status === 403 && typeof out?.error === 'string') return { refused: out.error };
  throw Error('presenter_unavailable');
};

// ── the person's answer ──
export interface WaitingView {
  id: string;
  /** Proved by the verifier's own key: the only thing said about who asks. */
  host: string;
  /** What her signature names. The request's `state` is not shown: only the verifier needs it. */
  request: Pick<CredentialRequest, 'clientId' | 'asked' | 'nonce' | 'responseUri' | 'expiresAt'>;
  /** What would be shown, by query id. Hers, to look at before she says yes. */
  credentials: Record<string, string>;
  /** The types she does not hold, or that have expired. While there is one she can only decline. */
  missing: string[];
}
export async function credentialRequestAction(input: unknown, ports: Ports & {
  settings: PresentationSettings; person: string; chainId: number; held(typeIds: readonly string[]): Promise<Record<string, string>>; present: Present;
}): Promise<{ status: 200 | 400 | 403 | 404; body: Record<string, unknown> }> {
  const c = input as { action?: unknown; id?: unknown; approval?: unknown; statement?: unknown } | null, keys = Object.keys(c ?? {}).sort().join(',');
  const shown = (request: CredentialRequest, held: Record<string, string>) =>
    Object.fromEntries(request.asked.flatMap((a) => held[a.typeId] ? [[a.id, held[a.typeId]!]] : []));
  if (c?.action === 'list' && keys === 'action') {
    const waiting = (await ports.waiting({ action: 'list' })).waiting ?? [];
    const held = waiting.length ? await ports.held(waiting.flatMap((w) => w.request.asked.map((a) => a.typeId))) : {};
    const { actor, publicKeyJwk } = ports.settings;
    return { status: 200, body: { actor, publicKeyJwk, requests: waiting.map(({ id, request: r }): WaitingView => ({ id, host: r.host,
      request: { clientId: r.clientId, asked: r.asked, nonce: r.nonce, responseUri: r.responseUri, expiresAt: r.expiresAt },
      credentials: shown(r, held), missing: r.asked.filter((a) => !held[a.typeId]).map((a) => a.typeId) })) } };
  }
  const approving = c?.action === 'approve' && keys === 'action,approval,id,statement';
  if (typeof c?.id !== 'string' || !(approving || (c?.action === 'decline' && keys === 'action,id'))) return { status: 400, body: { error: 'invalid_action' } };
  const id = c.id, found = (await ports.waiting({ action: 'read', id })).waiting?.[0]?.request;
  if (!found) return { status: 404, body: { error: 'request_gone' } };
  if (!approving) {
    await ports.waiting({ action: 'drop', id });
    await sendDeclined(found, ports);
    return { status: 200, body: { outcome: 'declined' } };
  }
  const credentials = shown(found, await ports.held(found.asked.map((a) => a.typeId)));
  if (Object.keys(credentials).length !== found.asked.length) return { status: 403, body: { error: 'credential_missing' } };
  const { clientId, asked, nonce, responseUri } = found;
  const signed = await ports.present({ holder: ports.person, approval: c.approval, request: { clientId, asked, nonce, responseUri }, credentials, holderKeyStatement: c.statement });
  if ('refused' in signed && Object.keys(signed).join() === 'refused') return { status: 403, body: { error: signed.refused } };
  await ports.waiting({ action: 'drop', id });
  const accepted = await sendPresentations(found, signed as Record<string, string>, ports);
  console.log(JSON.stringify({ kind: 'credentials_presented', askedBy: found.host, count: asked.length, accepted }));
  return { status: 200, body: { outcome: accepted ? 'presented' : 'not_accepted' } };
}
