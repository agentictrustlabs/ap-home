// THE HOLDER'S PROVER (private-scripture W4) — a Cloudflare Container beside the agent runtime, because the OpenAC 1k
// Prepare PROVING key is 274 MB and no Worker holds it. The runtime is its only caller (PROVER_SECRET).
//
// One call, POST /present: a person's anonymous credential + a verifier's proof request + the CHILD mandate the runtime
// derived from her standing `credential.present` wire for exactly this statement (one audience, one predicate program, one
// issuer facet, one presentation, minutes) → a presentation. Her device key lives in her key service and signs
// `ES256_SHA256` only under BOUND evidence; the external authority checks the mandate, signature,
// revocation, venue and predicate before releasing a signature for the challenge. Without a
// mandate that covers the statement, nothing is signed. This service holds no wire of its own and decides nothing.
//
// WHOSE KEY (spec 445 §3.2, audit H-8). The runtime names the HOLDER — the person in whose vault it read the credential —
// and sends the chain the child descends from. The release verifies that chain before every signature: its root is
// granted by the holder (her signature, read through the UniversalSignatureValidator), unrevoked, in window, and the
// audience / predicate program / issuer facet are within EVERY link, her standing wire included. The holder is never
// read out of the wire it is used to judge: a wire's own delegator says who signed it, not whose device key this is.
//
// PREPARE IS SLOW AND BIG (≈16 s, ≈45 MB) and a Prepare used twice links two presentations (`comm_W_shared`), so each is
// used ONCE. A small in-memory pool keeps one spare per (credential, predicate program), rebuilt in the background after
// each use; a container woken from sleep starts empty and the first presentation pays for its own Prepare.
//
//   GET  /health
//   POST /present   (Bearer PROVER_SECRET)  { credential, device, request, standing, mandate, actor, holder } → { presentation }
//   POST /warm      (Bearer PROVER_SECRET)  { credential, request }  → prepares a spare in the background
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compileOpenAcPredicates, prepareOpenAcCredential, presentOpenAc } from '@agenticprimitives/privacy-credentials';
import { createOpenAcBackend, OPENAC_SDK_VERSION, OPENAC_SDK_BUNDLE_VERSION } from '@agenticprimitives/privacy-credentials-openac';
import { intentDigest } from '@agenticprimitives/delegation';
import { deviceRelease } from './release-client.mjs';

const PORT = Number(process.env.PORT ?? 8080);
const KEYS = process.env.OPENAC_KEYS_DIR ?? '/keys';
const need = (k) => { const v = (process.env[k] ?? '').trim(); if (!v) { console.error(`${k} is required`); process.exit(2); } return v; };
const SECRET = need('PROVER_SECRET');
const RELEASE = { origin: need('PRESENTATION_RELEASE_ORIGIN'), token: need('PRESENTATION_RELEASE_TOKEN'),
  tenantId: need('AKCS_TENANT_ID'), chainId: Number(need('CHAIN_ID')) };

const t0 = Date.now();
const file = (n) => readFile(join(KEYS, n)).then((b) => new Uint8Array(b));
const backend = await createOpenAcBackend({ keys: { '1k': { prepareProvingKey: await file('1k_prepare_proving.key'), prepareVerifyingKey: await file('1k_prepare_verifying.key'), showProvingKey: await file('1k_show_proving.key'), showVerifyingKey: await file('1k_show_verifying.key') } } });
console.log(`prover: 1k keys loaded in ${Date.now() - t0} ms · openac-sdk ${OPENAC_SDK_VERSION} · bundle ${OPENAC_SDK_BUNDLE_VERSION}`);
// ── the Prepare pool ─────────────────────────────────────────────────────────────────────────────────────────────
const pool = new Map(); // `${credentialDigest}|${predicateDigest}` → { ready: prepared[], building: Promise|null }
const POOL_DEPTH = 1;
const predicateDigestOf = (request) => { const c = compileOpenAcPredicates(request.predicates); if (!c.ok) throw new Error(`the predicate program does not compile: ${c.detail}`); return intentDigest(c.expression); };
const slotOf = (credential, request) => `${credential.digest}|${predicateDigestOf(request)}`;
async function prepareOne(credential, request) {
  const p = await prepareOpenAcCredential({ jwt: credential.jwt, disclosures: credential.disclosures, issuerPublicKeyJwk: credential.issuerPublicKeyJwk, request, backend });
  if (!p.ok) throw new Error(`Prepare refused: ${p.reason} ${p.detail ?? ''}`);
  return p.prepared;
}
function refill(credential, request) {
  const key = slotOf(credential, request);
  const s = pool.get(key) ?? { ready: [], building: null };
  pool.set(key, s);
  if (s.building || s.ready.length >= POOL_DEPTH) return;
  s.building = prepareOne(credential, request).then((p) => { s.ready.push(p); }).catch((e) => console.warn('[prover] background Prepare failed:', e.message)).finally(() => { s.building = null; });
}
/** A Prepare used by nobody before — from the pool, or made now. Never returned to the pool. */
async function takePrepared(credential, request) {
  const key = slotOf(credential, request);
  const s = pool.get(key);
  if (s?.ready.length) return s.ready.shift();
  if (s?.building) { await s.building; if (s.ready.length) return s.ready.shift(); }
  return prepareOne(credential, request);
}

async function present(body) {
  const { credential, device, request, standing, mandate, actor, holder } = body;
  if (!credential?.jwt || !device?.keyId || !request || !standing?.wire || !mandate || !actor) return { status: 400, body: { error: 'credential, device, request, standing, mandate and actor are required' } };
  if (typeof holder !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(holder)) return { status: 400, body: { error: 'holder is required: the Smart Agent address of the person whose credential this is' } };
  const predicateDigest = predicateDigestOf(request);
  const statement = { audience: request.audience, predicateDigest, issuerKeyId: credential.issuerKeyId };
  const decisions = [];
  const signer = deviceRelease(RELEASE, { holder, device, actor, standing, mandate, statement });
  // The authority verifies both links against its own chain. Verify the
  // resulting signature locally against the key bound into the credential.
  const payload = JSON.parse(Buffer.from(credential.jwt.split('.')[1], 'base64url').toString());
  const key = await crypto.subtle.importKey('jwk', payload.cnf.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const sign = async bytes => {
    const signature = await signer.sign(bytes);
    if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, bytes)) throw Error('device_signature_invalid');
    decisions.push('allow');
    return signature;
  };
  const t = Date.now();
  const prepared = await takePrepared(credential, request);
  const tp = Date.now() - t;
  const shown = await presentOpenAc({ prepared, issuerKeyId: credential.issuerKeyId, request, device: { kind: 'signer', sign }, backend });
  refill(credential, request);
  if (!shown.ok) return { status: 422, body: { error: `Show refused: ${shown.reason}`, detail: shown.detail, decisions } };
  return { status: 200, body: { presentation: shown.presentation, decisions, ms: { prepare: tp, total: Date.now() - t } } };
}

const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
async function readBody(req) { let b = ''; for await (const c of req) { b += c; if (b.length > 2_000_000) throw new Error('too_large'); } return JSON.parse(b); }
http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://prover');
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) return json(res, 200, { ok: true, service: 'ap-home-holder-prover', sdk: OPENAC_SDK_VERSION, bundleVersion: OPENAC_SDK_BUNDLE_VERSION, pooled: [...pool.values()].reduce((a, s) => a + s.ready.length, 0), rssMb: Math.round(process.memoryUsage().rss / 1048576), upSeconds: Math.round((Date.now() - t0) / 1000) });
  if (req.method !== 'POST' || (url.pathname !== '/present' && url.pathname !== '/warm')) return json(res, 404, { error: 'not_found' });
  if (req.headers.authorization !== `Bearer ${SECRET}`) return json(res, 401, { error: 'unauthorized' });
  let body; try { body = await readBody(req); } catch (e) { return json(res, 400, { error: String(e.message ?? e) }); }
  try {
    if (url.pathname === '/warm') { if (!body?.credential?.jwt || !body?.request) return json(res, 400, { error: 'credential and request are required' }); refill(body.credential, body.request); return json(res, 202, { ok: true }); }
    const out = await present(body);
    return json(res, out.status, out.body);
  } catch (e) {
    console.error('[prover] present failed');
    return json(res, 500, { error: 'present_failed' });
  }
}).listen(PORT, () => console.log(`prover: listening on ${PORT}`));
