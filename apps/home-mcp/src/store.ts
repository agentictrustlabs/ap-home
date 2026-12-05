// THE STORE — one Durable Object for the Home MCP's OAuth state and the persons who connected. Rows are the
// authorization-server's own (client registrations, pending authorizations, codes, tokens) plus, per person, the
// ask-as-me wire the Home minted for the Home MCP's key. The wire is encrypted with a Worker-held KEK: a wiped
// object is a re-connect, never a bereavement (ADR-0055 — the delegation of record is on chain, revocable there).
import type { DelegationWireV1 } from '@agenticprimitives/a2a';

export interface ClientRow { client_id: string; client_secret_hash?: string; redirect_uris: string[]; client_name?: string; token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic'; created_at: number; /** Spec 397 §11 — the OPERATOR allowed this registration to request scope `act`. Never set by the registration body alone. */ act?: boolean }
export interface PendingRow { id: string; client_id: string; redirect_uri: string; state?: string; code_challenge: string; scope: string[]; resource: string; home_verifier: string; home_state: string; /** the nonce sent to the Home; the id_token must carry it (spec 445 D5) */ home_nonce: string; created_at: number }
export interface CodeRow { consentStartedAt?: number; code: string; client_id: string; redirect_uri: string; code_challenge: string; scope: string[]; resource: string; sub: string; created_at: number }
export interface TokenRow { consentStartedAt?: number; token_hash: string; kind: 'access' | 'refresh'; client_id: string; sub: string; scope: string[]; resource: string; exp: number; refresh_of?: string; created_at: number }
/** Spec 397 W3 — what the client declared at initialize, kept under the `Mcp-Session-Id` it echoes. */
export interface SessionRow {
  sub: string; client_id: string; caps: Record<string, unknown>; protocolVersion: string;
  /** What the host said it is (initialize's clientInfo). */
  clientInfo?: Record<string, unknown>;
  /** The last tools/call on this session: how the host called (a stream accepted? a progress token?) — diagnostics for
   *  the real client, which the gates cannot stand in for. */
  lastCall?: { at: number; name: string; acceptedStream: boolean; progressToken: boolean; streamed: boolean; elicitation?: string };
  calls?: number;
}
export interface ElicitAnswer { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }
export interface ElicitRow { sub: string; client_id: string; runRef: string; stepRef: string; answer?: ElicitAnswer }
export interface PersonRow { sub: string; agent: string; agent_name?: string; wire_enc: string; wire_iv: string; wire_ref: string; connected_at: number; client_ids: string[]; /** Spec 397 §11 — her ACT grant (standing wires, one per capability), sealed like the ask wire; absent until an act client connected. */ act_enc?: string; act_iv?: string }

export class HomeMcpStoreDO {
  private readonly sql: SqlStorage;
  constructor(private readonly state: DurableObjectState) {
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS clients (client_id TEXT PRIMARY KEY, row TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, row TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, row TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tokens (token_hash TEXT PRIMARY KEY, row TEXT NOT NULL, exp INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS persons (sub TEXT PRIMARY KEY, row TEXT NOT NULL)`);
    // Spec 397 W3 — an MCP session (what the client declared at initialize) and an elicitation in flight (the
    // question a run asked, waiting for the host's answer). Both serving-plane, both short-lived.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, row TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS elicit (id TEXT PRIMARY KEY, row TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS withdrawals (sub TEXT NOT NULL, client TEXT NOT NULL, cutoff INTEGER NOT NULL, PRIMARY KEY(sub, client))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS withdrawal_receipts (sub TEXT NOT NULL, client TEXT NOT NULL, notice TEXT NOT NULL, cutoff INTEGER NOT NULL, PRIMARY KEY(sub, client, notice))`);
    for (const table of ['tokens', 'codes', 'sessions', 'elicit']) {
      this.sql.exec(`CREATE INDEX IF NOT EXISTS ${table}_connection ON ${table}(lower(json_extract(row, '$.sub')), json_extract(row, '$.client_id'))`);
    }
    // Rate windows (registrations per caller per hour, and the like): a counter, a rebuild, never a record.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS rate (key TEXT PRIMARY KEY, n INTEGER NOT NULL, since INTEGER NOT NULL)`);
  }
  private consentCurrent(sub: string, client: string, started: number): boolean {
    const [r] = [...this.sql.exec('SELECT cutoff FROM withdrawals WHERE sub = ? AND client = ?', sub.toLowerCase(), client)];
    return Number.isSafeInteger(started) && (!r || started > Number(r.cutoff));
  }
  private withdraw(sub: string, client: string, notice: string, now: number) {
    sub = sub.toLowerCase();
    return this.state.storage.transactionSync(() => {
      const [seen] = [...this.sql.exec('SELECT cutoff FROM withdrawal_receipts WHERE sub = ? AND client = ? AND notice = ?', sub, client, notice)];
      if (seen) return { accepted: true, effectiveAt: Number(seen.cutoff), notice };
      const [registered] = [...this.sql.exec('SELECT 1 FROM clients WHERE client_id = ?', client)];
      if (!registered) return { accepted: false };
      // Retire outstanding authorizations, including a refresh or callback between its read and its write.
      this.sql.exec('INSERT INTO withdrawals VALUES (?, ?, ?) ON CONFLICT(sub,client) DO UPDATE SET cutoff = max(cutoff, excluded.cutoff)', sub, client, now);
      for (const table of ['tokens', 'codes', 'sessions', 'elicit']) {
        this.sql.exec(`DELETE FROM ${table} WHERE lower(json_extract(row, '$.sub')) = ? AND json_extract(row, '$.client_id') = ?`, sub, client);
      }
      this.sql.exec('INSERT INTO withdrawal_receipts VALUES (?, ?, ?, ?)', sub, client, notice, now);
      return { accepted: true, effectiveAt: now, notice };
    });
  }
  async fetch(request: Request): Promise<Response> {
    const { op, key, row, ttlMs } = (await request.json()) as { op: string; key?: string; row?: unknown; ttlMs?: number };
    const now = Date.now();
    const json = (b: unknown) => Response.json(b);
    switch (op) {
      case 'client.put': this.sql.exec(`INSERT OR REPLACE INTO clients (client_id, row) VALUES (?, ?)`, key, JSON.stringify(row)); return json({ ok: true });
      case 'client.get': { const r = [...this.sql.exec(`SELECT row FROM clients WHERE client_id = ?`, key)][0]; return json({ ok: true, row: r ? JSON.parse(String(r.row)) : null }); }
      case 'client.list': return json({ ok: true, rows: [...this.sql.exec(`SELECT row FROM clients`)].map((r) => JSON.parse(String(r.row))) });
      case 'pending.put': this.sql.exec(`INSERT OR REPLACE INTO pending (id, row, created_at) VALUES (?, ?, ?)`, key, JSON.stringify(row), now); return json({ ok: true });
      case 'pending.take': { const r = [...this.sql.exec(`SELECT row, created_at FROM pending WHERE id = ?`, key)][0]; this.sql.exec(`DELETE FROM pending WHERE id = ?`, key); if (!r || now - Number(r.created_at) > (ttlMs ?? 600_000)) return json({ ok: true, row: null }); return json({ ok: true, row: JSON.parse(String(r.row)) }); }
      case 'consent.withdraw': {
        const r = row as { sub: string; client: string; notice: string };
        return json(this.withdraw(r.sub, r.client, r.notice, now));
      }
      case 'code.put': {
        const code = row as CodeRow;
        if (!this.consentCurrent(code.sub, code.client_id, code.consentStartedAt ?? code.created_at)) return json({ withdrawn: true });
        this.sql.exec(`INSERT OR REPLACE INTO codes (code, row, created_at) VALUES (?, ?, ?)`, key, JSON.stringify(row), now); return json({ ok: true });
      }
      case 'code.take': { const r = [...this.sql.exec(`SELECT row, created_at FROM codes WHERE code = ?`, key)][0]; this.sql.exec(`DELETE FROM codes WHERE code = ?`, key); if (!r || now - Number(r.created_at) > (ttlMs ?? 300_000)) return json({ ok: true, row: null }); return json({ ok: true, row: JSON.parse(String(r.row)) }); }
      case 'token.put': { const t = row as TokenRow;
        if (!this.consentCurrent(t.sub, t.client_id, t.consentStartedAt!)) return json({ withdrawn: true });
        this.sql.exec(`INSERT OR REPLACE INTO tokens (token_hash, row, exp) VALUES (?, ?, ?)`, key, JSON.stringify(t), t.exp); this.sql.exec(`DELETE FROM tokens WHERE exp <= ?`, now); return json({ ok: true }); }
      case 'token.get': { const r = [...this.sql.exec(`SELECT row, exp FROM tokens WHERE token_hash = ?`, key)][0]; if (!r || Number(r.exp) <= now) return json({ ok: true, row: null }); return json({ ok: true, row: JSON.parse(String(r.row)) }); }
      case 'token.take': { const r = [...this.sql.exec(`SELECT row, exp FROM tokens WHERE token_hash = ?`, key)][0]; this.sql.exec(`DELETE FROM tokens WHERE token_hash = ?`, key); if (!r || Number(r.exp) <= now) return json({ ok: true, row: null }); return json({ ok: true, row: JSON.parse(String(r.row)) }); }
      case 'token.delete': this.sql.exec(`DELETE FROM tokens WHERE token_hash = ?`, key); return json({ ok: true });
      case 'token.clientsFor': { const r = row as { sub: string }; const ids = new Set<string>(); for (const x of [...this.sql.exec(`SELECT row, exp FROM tokens`)]) { if (Number(x.exp) <= now) continue; const t = JSON.parse(String(x.row)) as TokenRow; if (t.sub === r.sub) ids.add(t.client_id); } return json({ ok: true, clients: [...ids] }); }
      case 'token.deleteFor': { const r = row as { sub: string; client_id?: string }; for (const x of [...this.sql.exec(`SELECT token_hash, row FROM tokens`)]) { const t = JSON.parse(String(x.row)) as TokenRow; if (t.sub === r.sub && (!r.client_id || t.client_id === r.client_id)) this.sql.exec(`DELETE FROM tokens WHERE token_hash = ?`, x.token_hash); } return json({ ok: true }); }
      case 'person.put': this.sql.exec(`INSERT OR REPLACE INTO persons (sub, row) VALUES (?, ?)`, key, JSON.stringify(row)); return json({ ok: true });
      case 'person.get': { const r = [...this.sql.exec(`SELECT row FROM persons WHERE sub = ?`, key)][0]; return json({ ok: true, row: r ? JSON.parse(String(r.row)) : null }); }
      case 'person.delete': this.sql.exec(`DELETE FROM persons WHERE sub = ?`, key); return json({ ok: true });
      case 'session.put': this.sql.exec(`INSERT OR REPLACE INTO sessions (id, row, created_at) VALUES (?, ?, ?)`, key, JSON.stringify(row), now); this.sql.exec(`DELETE FROM sessions WHERE created_at < ?`, now - 7 * 86_400_000); return json({ ok: true });
      case 'rate.hit': { const r = row as { windowMs: number }; const [cur] = [...this.sql.exec(`SELECT n, since FROM rate WHERE key = ?`, key)]; if (!cur || now - Number(cur.since) > r.windowMs) { this.sql.exec(`INSERT OR REPLACE INTO rate (key, n, since) VALUES (?, 1, ?)`, key, now); this.sql.exec(`DELETE FROM rate WHERE since < ?`, now - 2 * r.windowMs); return json({ ok: true, n: 1 }); } this.sql.exec(`UPDATE rate SET n = n + 1 WHERE key = ?`, key); return json({ ok: true, n: Number(cur.n) + 1 }); }
      case 'session.update': { const r = [...this.sql.exec(`SELECT row FROM sessions WHERE id = ?`, key)][0]; if (!r) return json({ ok: true, row: null }); const cur = JSON.parse(String(r.row)) as Record<string, unknown>; const next = { ...cur, ...(row as Record<string, unknown>) }; this.sql.exec(`UPDATE sessions SET row = ? WHERE id = ?`, JSON.stringify(next), key); return json({ ok: true, row: next }); }
      case 'session.get': { const r = [...this.sql.exec(`SELECT row FROM sessions WHERE id = ?`, key)][0]; return json({ ok: true, row: r ? JSON.parse(String(r.row)) : null }); }
      case 'elicit.put': this.sql.exec(`INSERT OR REPLACE INTO elicit (id, row, created_at) VALUES (?, ?, ?)`, key, JSON.stringify(row), now); this.sql.exec(`DELETE FROM elicit WHERE created_at < ?`, now - 600_000); return json({ ok: true });
      case 'elicit.get': { const r = [...this.sql.exec(`SELECT row FROM elicit WHERE id = ?`, key)][0]; return json({ ok: true, row: r ? JSON.parse(String(r.row)) : null }); }
      case 'elicit.answer': { const r = [...this.sql.exec(`SELECT row FROM elicit WHERE id = ?`, key)][0]; if (!r) return json({ ok: true, row: null }); const cur = JSON.parse(String(r.row)) as Record<string, unknown>; const next = { ...cur, answer: row }; this.sql.exec(`UPDATE elicit SET row = ? WHERE id = ?`, JSON.stringify(next), key); return json({ ok: true, row: next }); }
      case 'elicit.delete': this.sql.exec(`DELETE FROM elicit WHERE id = ?`, key); return json({ ok: true });
      default: return json({ ok: false, error: `unknown op ${op}` }, );
    }
  }
}

/** The one client-side handle over the object. */
export class ConsentWithdrawn extends Error {}
export class Store {
  // One handle per OAuth exchange. Token rotation inherits the consumed grant's original consent.
  private consumed?: { sub: string; client: string; started: number };
  constructor(private readonly stub: DurableObjectStub) {}
  private async call<T = unknown>(op: string, key?: string, row?: unknown, ttlMs?: number): Promise<T> {
    const res = await this.stub.fetch(new Request('https://store/', { method: 'POST', body: JSON.stringify({ op, key, row, ttlMs }) }));
    if (!res.ok) throw new Error('Home MCP store unavailable');
    const result = await res.json() as { withdrawn?: boolean };
    if (result.withdrawn) throw new ConsentWithdrawn('Consent was withdrawn. Start a new authorization.');
    return result as T;
  }
  withdraw(sub: string, client: string, notice: string) {
    return this.call<{ accepted: boolean; effectiveAt?: number; notice?: string }>('consent.withdraw', undefined, { sub, client, notice });
  }
  putClient(r: ClientRow) { return this.call('client.put', r.client_id, r); }
  async getClient(id: string): Promise<ClientRow | null> { return (await this.call<{ row: ClientRow | null }>('client.get', id)).row; }
  /** Every registration (the operator's listing, spec 397 §11.1). */
  async listClients(): Promise<ClientRow[]> { return (await this.call<{ rows?: ClientRow[] }>('client.list')).rows ?? []; }
  /** One more hit on a window; the count within it. */
  async rateHit(key: string, windowMs: number): Promise<number> { return (await this.call<{ n: number }>('rate.hit', key, { windowMs })).n; }
  putSession(id: string, r: SessionRow) { return this.call('session.put', id, r); }
  async getSession(id: string): Promise<SessionRow | null> { return (await this.call<{ row: SessionRow | null }>('session.get', id)).row; }
  updateSession(id: string, patch: Partial<SessionRow>) { return this.call('session.update', id, patch); }
  putElicit(id: string, r: ElicitRow) { return this.call('elicit.put', id, r); }
  async getElicit(id: string): Promise<ElicitRow | null> { return (await this.call<{ row: ElicitRow | null }>('elicit.get', id)).row; }
  async answerElicit(id: string, answer: ElicitAnswer): Promise<ElicitRow | null> { return (await this.call<{ row: ElicitRow | null }>('elicit.answer', id, answer)).row; }
  deleteElicit(id: string) { return this.call('elicit.delete', id); }
  putPending(r: PendingRow) { return this.call('pending.put', r.id, r); }
  async takePending(id: string): Promise<PendingRow | null> { return (await this.call<{ row: PendingRow | null }>('pending.take', id)).row; }
  putCode(r: CodeRow) { return this.call('code.put', r.code, r); }
  async takeCode(code: string): Promise<CodeRow | null> { const { row } = await this.call<{ row: CodeRow | null }>('code.take', code);
    if (row) this.consumed = { sub: row.sub, client: row.client_id, started: row.consentStartedAt ?? row.created_at };
    return row; }
  putToken(hash: string, r: TokenRow) {
    if (!this.consumed || this.consumed.sub !== r.sub || this.consumed.client !== r.client_id) throw new Error('Missing consumed grant');
    return this.call('token.put', hash, { ...r, consentStartedAt: this.consumed.started });
  }
  async getToken(hash: string): Promise<TokenRow | null> { return (await this.call<{ row: TokenRow | null }>('token.get', hash)).row; }
  /** Read AND delete in one step: refresh rotation spends the presented token through this (spec 445 / ING-17). */
  async takeToken(hash: string): Promise<TokenRow | null> { const { row } = await this.call<{ row: TokenRow | null }>('token.take', hash);
    if (row) this.consumed = { sub: row.sub, client: row.client_id, started: row.consentStartedAt ?? row.created_at * 1000 };
    return row; }
  deleteToken(hash: string) { return this.call('token.delete', hash); }
  deleteTokensFor(sub: string, client_id?: string) { return this.call('token.deleteFor', undefined, { sub, client_id }); }
  /** The clients that still hold a live token for this person — the ones that count against the cap. */
  async liveClientsFor(sub: string): Promise<string[]> { return (await this.call<{ clients: string[] }>('token.clientsFor', undefined, { sub })).clients; }
  putPerson(r: PersonRow) { return this.call('person.put', r.sub, r); }
  async getPerson(sub: string): Promise<PersonRow | null> { return (await this.call<{ row: PersonRow | null }>('person.get', sub)).row; }
  deletePerson(sub: string) { return this.call('person.delete', sub); }
}

/** The wire at rest: AES-GCM under a Worker-held KEK, never plaintext in the object. */
export async function sealWire(kek: CryptoKey, wire: DelegationWireV1): Promise<{ enc: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, kek, new TextEncoder().encode(JSON.stringify(wire)));
  return { enc: b64(new Uint8Array(ct)), iv: b64(iv) };
}
export async function openWire(kek: CryptoKey, enc: string, iv: string): Promise<DelegationWireV1> {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, kek, unb64(enc));
  return JSON.parse(new TextDecoder().decode(pt)) as DelegationWireV1;
}
export async function kekFrom(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`home-mcp-kek:${secret}`));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export const b64 = (u: Uint8Array): string => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const randomToken = (bytes = 32): string => b64(crypto.getRandomValues(new Uint8Array(bytes)));
export async function sha256b64(s: string): Promise<string> { return b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))); }
