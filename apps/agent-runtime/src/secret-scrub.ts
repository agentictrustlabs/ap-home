// NO GATEWAY KEY IN A RESPONSE (Paul Martel's security pass, 2026-11-20).
//
// RPC_URL carries the server's chain-gateway key as `?k=<key>`. viem puts the whole URL in its error messages (an HTTP
// 429 from the gateway, a timeout), and many routes answer `detail: e.message` — so a visitor who caused one could read
// the server's key. About a hundred call sites build a transport from RPC_URL, some inside packages, so the guard is
// at the one place every answer passes: the response. Every JSON or plain-text response is scanned for the key (and the
// whole URL) and they are replaced with "[redacted]". Streams (event-stream and anything else) are left alone.
// The key itself should be rotated once this is live, since it may already have been shown.

/** The strings that must never leave the Worker: each RPC URL in env that carries a `k` key, and that key. */
export function gatewaySecrets(env: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!/RPC_URL/.test(name) || /BROWSER/.test(name) || typeof value !== 'string' || !value) continue;
    try {
      const u = new URL(value.trim());
      const k = u.searchParams.get('k');
      if (k && k.length >= 12) {
        out.add(k);
        out.add(encodeURIComponent(k));
        out.add(value.trim());
      }
    } catch { /* not a URL: nothing to protect */ }
  }
  // Longest first, so the whole URL is replaced before the key inside it.
  return [...out].sort((a, b) => b.length - a.length);
}

export function scrubText(text: string, secrets: readonly string[]): string {
  let t = text;
  for (const s of secrets) if (t.includes(s)) t = t.split(s).join('[redacted]');
  return t;
}

/** The same response, with any secret replaced — or the original when there is nothing to scrub. */
export async function scrubResponse(res: Response, secrets: readonly string[]): Promise<Response> {
  if (secrets.length === 0 || !res.body) return res;
  const ct = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!(ct.includes('json') || ct.startsWith('text/plain'))) return res;
  const text = await res.text();
  const clean = scrubText(text, secrets);
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  return new Response(clean, { status: res.status, statusText: res.statusText, headers });
}

// ── NO CREDENTIAL IN TEXT (spec 450 §8.3, AIMS M5) ──────────────────────────────────────────────────────────────────
// The planted-marker gate (test/m5-planted-marker.test.ts) found that a server's ERROR TEXT is a credential channel:
// an MCP server (or Google, GitHub) that answers 401 with "invalid token: Bearer <token>" put the connector's bearer
// into the step's error, which the loop hands back to the model on the next planning call, keeps on the receipt and
// writes into the audit row. The rule is ap-town's `@ap-town/redact` boundary method: EXACT-match needles — the
// credential's own value (and its URL-encoded form) — replaced where text crosses a boundary. Never a prefix or shape
// rule: those redact public output and still miss the secret (ap-town fix-up 6).

/** Shorter than this is not a credential this scrub can tell from ordinary words (a needle of "ok" would mangle text). */
const MIN_NEEDLE = 12;

/** The exact needles for credential values: each value and its URL-encoded form, longest first. */
export function credentialNeedles(values: ReadonlyArray<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const raw of values) {
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (v.length < MIN_NEEDLE) continue;
    out.add(v);
    const enc = encodeURIComponent(v);
    if (enc !== v) out.add(enc);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** `text` with every occurrence of the given credential values replaced. Used by the connector clients on whatever a
 *  server answers, BEFORE it becomes an error, an observation or an answer. */
export function scrubCredential(text: string, ...values: Array<string | null | undefined>): string {
  return scrubText(text, credentialNeedles(values));
}

/**
 * Which bindings hold a secret, by the SHAPE of their name (the match on the value itself is exact): a name ending in
 * SECRET / SECRETS / _KEY / _KEYS / TOKEN / TOKENS / PASSWORD / _JSON / SALT / MARKER / HEADERS, or the per-subject
 * connector family `AP_CONNECTOR_GITHUB_TOKEN_<subject>`. A rule rather than a list, so a secret binding added
 * tomorrow is scrubbed without anyone remembering to list it (and so this file names no custody secret — doctor rules
 * `internal-marker-split`, `no-private-keys`). Public configuration that happens to match (`COMPOSER_MAX_TOKENS`, a
 * boolean flag) is shorter than a needle (12 characters) and is never matched.
 */
export const SECRET_BINDING_NAME = /^CREDENTIAL_EVIDENCE$|(SECRETS?|_KEYS?|TOKENS?|PASSWORD|_JSON|SALT|MARKER|HEADERS)$|^AP_CONNECTOR_GITHUB_TOKEN_/;

/** Every secret this runtime holds, as exact needles: the RPC gateway key and URLs, each secret-named binding's value (from
 *  the Worker's env, and from `process.env` where a package reads it there — the local key provider's master secret),
 *  a comma list split into its parts, and the private key inside the KMS service-account JSON. Longest first. */
export function runtimeSecrets(env: Record<string, unknown>): string[] {
  const values: string[] = [];
  const procEnv = (typeof process !== 'undefined' ? (process.env as Record<string, string | undefined>) : {}) ?? {};
  const take = (v: unknown) => {
    if (typeof v !== 'string' || !v.trim()) return;
    values.push(v);
    if (v.includes(',')) values.push(...v.split(','));
    for (const part of v.split(',')) { const i = part.indexOf('='); if (i > 0) values.push(part.slice(i + 1)); } // `k=v,k=v` header lists
    if (v.trim().startsWith('{')) { try { const j = JSON.parse(v) as { private_key?: unknown; private_key_id?: unknown }; take(j.private_key); take(j.private_key_id); } catch { /* not JSON */ } }
  };
  for (const src of [env, procEnv as Record<string, unknown>]) for (const [name, v] of Object.entries(src)) if (SECRET_BINDING_NAME.test(name)) {
    take(v);
    if (name === 'CREDENTIAL_EVIDENCE' && typeof v === 'string') {
      try {
        const { issuer, holder } = JSON.parse(v);
        take(issuer);
        take(holder);
      } catch { /* an invalid binding cannot provide a caller */ }
    }
  }
  return [...new Set([...gatewaySecrets(env), ...credentialNeedles(values)])].sort((a, b) => b.length - a.length);
}

/** A value with every string in it scrubbed of `secrets`. Returns the SAME object when nothing matched (no copy), a
 *  copy otherwise; an `Error`'s message is scrubbed in place so its class (NotPerformed, …) is kept. */
export function scrubDeep<T>(value: T, secrets: readonly string[], depth = 0): T {
  if (!secrets.length || depth > 24) return value;
  if (typeof value === 'string') return scrubText(value, secrets) as T;
  if (value instanceof Error) {
    const m = scrubText(value.message, secrets);
    if (m !== value.message) { try { value.message = m; } catch { /* frozen */ } }
    if (typeof value.stack === 'string') { const s = scrubText(value.stack, secrets); if (s !== value.stack) { try { value.stack = s; } catch { /* frozen */ } } }
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((x) => { const y = scrubDeep(x, secrets, depth + 1); if (y !== x) changed = true; return y; });
    return (changed ? out : value) as T;
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) { const y = scrubDeep(v, secrets, depth + 1); if (y !== v) changed = true; out[k] = y; }
    return (changed ? out : value) as T;
  }
  return value;
}

/** Only the ERROR WORDS of a value: Error instances and string fields named error / reason / message / detail / refused,
 *  at any depth. For needles that may legitimately appear in a result (a presented mandate's signature: a grants listing
 *  returns that wire) but must never be echoed back in an error (review F5). */
export function scrubErrorWords<T>(value: T, secrets: readonly string[], depth = 0): T {
  if (!secrets.length || depth > 24) return value;
  if (value instanceof Error) return scrubDeep(value, secrets);
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((x) => { const y = scrubErrorWords(x, secrets, depth + 1); if (y !== x) changed = true; return y; });
    return (changed ? out : value) as T;
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const y = typeof v === 'string' ? (ERROR_FIELD.test(k) ? scrubText(v, secrets) : v) : scrubErrorWords(v, secrets, depth + 1);
      if (y !== v) changed = true; out[k] = y;
    }
    return (changed ? out : value) as T;
  }
  return value;
}
const ERROR_FIELD = /^(error|reason|message|detail|refused|why)$/i;
