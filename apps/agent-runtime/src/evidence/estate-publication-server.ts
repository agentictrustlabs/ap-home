// THE ESTATE STATION'S PUBLICATION LISTENER (estate-publication-broker.ts says what it decides and why it exists).
//
// An operator process on the custody-side host, beside the station's authority (estate-server.ts, port 8791). It
// runs as its own user with its own policy directory, exchange bearer, chain reader, callers, ledger and port. It
// holds no private key: the evidence key stays in the operator's key vault and signs through the
// host's assigned identity (managed-es256.ts); the estate's list keys and revision key stay in the estate's tenant on
// the isolated key-service listener, asked with a 30-second token from the estate exchange's PUBLICATION path
// (email-workload.ts `estatePublicationExchange`: the authority's path mints only `vc`), over
// the same private transport as the email and naming stations (email-private-custody.ts). Loopback only, port 8799;
// a Worker reaches it through a private VPC service on the operator's tunnel, never a public address.
//
//   POST /v1/estate-publication/publish            x-ap-authorization: Bearer <a `publication` caller's token>
//        { estate, head, lists: { revocation, suspension, token } }
//        →  200 { lists: { revocation, suspension, token }, revision }      four signatures, base64url
//   POST /v1/estate-publication/accreditor-list    x-ap-authorization: Bearer <an `accreditor` caller's token>
//        { account, keyId, signingInput }
//        →  200 { signature }
//   either  →  403 { "error": "publication_refused" }   |   503 { "error": "publication_unavailable" }
//
// THE KEY SERVICE ALLOWS EACH CALLER 15 REQUESTS A MINUTE, and a public-key read counts. So a key's public key is
// read once per process and kept (one signer per tenant, role and key), nothing is retried, and publications run one
// at a time. One publication is four signing requests over three callers.
//
// Files in the policy directory ($ESTATE_PUBLICATION_POLICY_DIR, default /etc/ap-estate-publication; 0600, read at
// start, the callers at each call):
//   publication.json           { baseUrl, pins, keys, managed, workload, chain: { finalityUrl }, accreditors? }
//   publication-callers.json   [{ role: "publication" | "accreditor", tokenHash, validFrom, expiresAt }]  (1 to 4)
//   exchange.token             this process's own bearer at the estate exchange's publication path (pilot mode only)
//   rpc.url                    this host's own reader of the estate's chain
// Ledger: $ESTATE_PUBLICATION_LEDGER, default /var/lib/ap-estate-publication/publication.db (`--initialize` creates
// it, once). systemd runs `--check` before each start.
//
// `--check` parses the configuration and exits. Nothing here writes a log line that carries a token or a request body.
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { createAkcsEs256Signer } from '@agenticprimitives/key-custody';
import { finalitySource, jsonRpc, pinnedChainPort } from '@ap-home/shared/verified-chain';
import { estatePublicationPort } from '../issuer-publication-stations.js';
import { privateEmailCustody } from './email-private-custody.js';
import { emailWorkload, estatePublicationCaller, estatePublicationExchange, estateSecondCaller, estateTenant, managedKey, origin, pilotExchange, pinWorkloadOrigin, publicationRoles, time, workloadConfig, type Role } from './email-workload.js';
import { createManagedEs256 } from './managed-es256.js';
import { ACCREDITOR_LIST_PATH, ESTATE_PUBLICATION_PATH, accreditorListsConfig, createAccreditorLists, createEstatePublication, estatePublicationKeys,
  ledgerAllows, revisionBrokerPins, type AccreditorListsConfig, type EstatePublicationKeys, type RevisionBrokerPins } from './estate-publication-broker.js';

export { estatePublicationPort };
const STATUS_READ = [{ type: 'function', name: 'getBytes32Property', stateMutability: 'view', inputs: [{ name: 'subject', type: 'address' }, { name: 'predicate', type: 'bytes32' }], outputs: [{ type: 'bytes32' }] }] as const;
function must(ok: unknown): asserts ok { if (!ok) throw Error('revision_broker_not_configured'); }

/** The ledger over SQLite: one row per revision evidence token, and one per request asked of the key service. */
export function publicationLedger(db: DatabaseSync, estate: string, initialize = false) {
  db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000');
  if (initialize) {
    db.exec('CREATE TABLE IF NOT EXISTS revisions (estate TEXT NOT NULL, sequence INTEGER NOT NULL, issued_at INTEGER NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL) STRICT');
    db.exec('CREATE TABLE IF NOT EXISTS attempts (kind TEXT NOT NULL, at INTEGER NOT NULL) STRICT');
  }
  const last = db.prepare('SELECT sequence, issued_at FROM revisions WHERE estate = ? ORDER BY sequence DESC, issued_at DESC LIMIT 1');
  const recent = db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE estate = ? AND at > ?');
  const insert = db.prepare('INSERT INTO revisions (estate, sequence, issued_at, digest, at) VALUES (?,?,?,?,?)');
  const asked = db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE kind = ? AND at > ?');
  const ask = db.prepare('INSERT INTO attempts (kind, at) VALUES (?,?)');
  const forget = db.prepare('DELETE FROM attempts WHERE at <= ?');
  const within = <T>(work: () => T | false): T | false => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const done = work();
      db.exec(done === false ? 'ROLLBACK' : 'COMMIT');
      return done;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  return {
    advance(entry: { sequence: number; issuedAt: number; digest: string; at: number; maxPerHour: number }): boolean {
      return within(() => {
        const row = last.get(estate) as { sequence: number; issued_at: number } | undefined;
        const n = Number((recent.get(estate, entry.at - 3600) as { n: number }).n);
        if (!ledgerAllows(row ? { sequence: Number(row.sequence), issuedAt: Number(row.issued_at) } : null, n, entry)) return false;
        insert.run(estate, entry.sequence, entry.issuedAt, entry.digest, entry.at);
        return true;
      }) === true;
    },
    /** One request about to be asked of the key service, counted before it is asked. */
    attempt(kind: string, at: number, maxPerHour: number): boolean {
      return within(() => {
        const scoped = estate + ':' + kind;
        if (Number((asked.get(scoped, at - 3600) as { n: number }).n) >= maxPerHour) return false;
        forget.run(at - 2 * 3600);
        ask.run(scoped, at);
        return true;
      }) === true;
    },
  };
}

const listKey = z.strictObject({ akcsKeyId: z.string(), publicKeyJwk: z.unknown() });
const file = z.strictObject({
  /** The isolated key-service listener, as the stations name it. */
  baseUrl: origin,
  pins: z.unknown(),
  keys: z.strictObject({ lists: z.tuple([listKey, listKey]), revision: z.strictObject({ publicKeyJwk: z.unknown() }) }),
  /** The operator's managed evidence key. `pins.evidence` names the issuer and audience its tokens carry. */
  managed: managedKey,
  workload: workloadConfig,
  chain: z.strictObject({ finalityUrl: origin }),
  accreditors: z.unknown().optional(),
});
export interface EstatePublicationConfig {
  baseUrl: string; pins: RevisionBrokerPins; keys: EstatePublicationKeys; managed: z.infer<typeof managedKey>;
  workload: z.infer<typeof workloadConfig>; chain: { finalityUrl: string }; accreditors?: AccreditorListsConfig;
}
export function estatePublicationConfig(text: string): EstatePublicationConfig {
  let c: z.infer<typeof file>;
  try { c = file.parse(JSON.parse(text)); } catch { throw Error('revision_broker_not_configured'); }
  const pins = revisionBrokerPins(c.pins), keys = estatePublicationKeys(c.keys, pins);
  // The estate's keys are in the estate's own tenant on the isolated listener, never the shared key service.
  must(pins.tenantId === estateTenant(pins.estate)('publication'));
  try { pinWorkloadOrigin(c.baseUrl, c.workload); } catch { must(false); }
  // The key-service token and the evidence token are two authorities with two keys.
  must(c.workload.issuer !== pins.evidence.issuer && c.workload.audience !== pins.evidence.audience);
  if (c.workload.mode === 'isolated') must(c.workload.managed.publicKeyJwk.x !== c.managed.publicKeyJwk.x);
  const accreditors = c.accreditors === undefined ? undefined : accreditorListsConfig(c.accreditors, pins.estate);
  // The accreditors' tenant is not the issuer's, and no accreditor entry names one of the issuer's keys.
  if (accreditors) must(accreditors.tenant !== pins.tenantId && accreditors.entries.every((e) =>
    ![pins.keyId, keys.lists[0].akcsKeyId, keys.lists[1].akcsKeyId].includes(e.keyId)));
  return { baseUrl: c.baseUrl, pins, keys, managed: c.managed, workload: c.workload, chain: c.chain, ...(accreditors ? { accreditors } : {}) };
}

const callers = z.array(z.strictObject({ role: z.enum(['publication', 'accreditor']), tokenHash: z.string().regex(/^[a-f0-9]{64}$/), validFrom: time, expiresAt: time })).min(1).max(4);
export function publicationCallers(text: string) {
  const list = callers.parse(JSON.parse(text));
  must(new Set(list.map((c) => c.tokenHash)).size === list.length);
  return list;
}

function main() {
  process.umask(0o077);
  const dir = process.env.ESTATE_PUBLICATION_POLICY_DIR ?? '/etc/ap-estate-publication';
  const dbPath = process.env.ESTATE_PUBLICATION_LEDGER ?? '/var/lib/ap-estate-publication/publication.db';
  must(isAbsolute(dir) && isAbsolute(dbPath));
  if (process.argv[2] === '--initialize') {
    closeSync(openSync(dbPath, 'wx', 0o600));
    const db = new DatabaseSync(dbPath);
    publicationLedger(db, '', true);
    db.close();
    return;
  }
  const read = (name: string) => readFileSync(join(dir, name), 'utf8').trim();
  const c = estatePublicationConfig(read('publication.json'));
  const evidenceKey = createManagedEs256(c.managed);
  const rpc = read('rpc.url');
  must(/^https:\/\/\S+$/.test(rpc));
  const pilot = c.workload.mode === 'pilot';
  const bearer = pilot ? read('exchange.token') : undefined;
  // One workload per tenant: each mints only for its own tenant's callers and role names, at the publication path.
  const workloadFor = (callerOf: (role: Role) => string, allowed: readonly string[]) =>
    emailWorkload(c.workload, pilot ? pilotExchange(bearer!, fetch, callerOf, estatePublicationExchange, allowed) : undefined, Date.now, callerOf, allowed);
  const issuerWorkload = workloadFor(estatePublicationCaller(c.pins.estate), publicationRoles);
  const accreditorWorkload = c.accreditors ? workloadFor(estateSecondCaller(c.accreditors.tenant), [...new Set(c.accreditors.entries.map((e) => e.role))]) : undefined;
  if (process.argv[2] === '--check') { publicationCallers(read('publication-callers.json')); return; }
  must(statSync(dbPath).isFile());
  const db = new DatabaseSync(dbPath);
  const ledger = publicationLedger(db, c.pins.estate);
  // One signer per tenant, role and key, made once: its public key is read from the key service a single time. The
  // revision's evidence is handed to its signer for the one signature in flight.
  const signers = new Map<string, ReturnType<typeof createAkcsEs256Signer>>();
  let evidenceInFlight: { audience: string; evidenceToken: string } | undefined;
  const signerOf = (tenantId: string, workload: ReturnType<typeof workloadFor>, role: string, keyId: string, signingPurpose: 'ES256_STATUS_SHA256' | 'ES256_STATUS_REVISION_SHA256') => {
    const name = [tenantId, role, keyId, signingPurpose].join(' ');
    let made = signers.get(name);
    if (!made) {
      made = createAkcsEs256Signer({ baseUrl: c.baseUrl, tenantId, tokenProvider: async () => (await workload(role as Role)).token, acceptedProtectionLevels: ['CVM_WRAPPED' as const],
        maxRetries: 0, timeoutMs: 7000, fetch: pilot ? privateEmailCustody() : fetch },
        { keyId, signingPurpose, ...(signingPurpose === 'ES256_STATUS_REVISION_SHA256' ? { evidence: async () => { if (!evidenceInFlight) throw Error('no evidence'); return evidenceInFlight; } } : {}) });
      signers.set(name, made);
      made.catch(() => signers.delete(name));
    }
    return made;
  };
  const [, , address] = c.pins.issuer.split(':') as [string, string, `0x${string}`];
  const town = pinnedChainPort({ chainId: c.pins.chainId, epoch: c.pins.townEpoch, rpc: jsonRpc(rpc), finality: finalitySource({ url: c.chain.finalityUrl }) });
  const publishOnce = createEstatePublication(c.pins, c.keys, {
    now: Date.now, signer: evidenceKey, ledger,
    readCommitment: () => town.readAtHead<`0x${string}`>({ address: c.pins.resolver, abi: STATUS_READ, functionName: 'getBytes32Property', args: [address, c.pins.predicate] }),
    // One signature per call, no retry. The key service reads the list itself under the list purpose; the revision
    // goes with the evidence this process just signed for exactly these bytes.
    async sign({ role, keyId, purpose, message, evidence }) {
      const signer = await signerOf(c.pins.tenantId, issuerWorkload, role, keyId, purpose);
      evidenceInFlight = evidence;
      try { return await signer.sign(message); } finally { evidenceInFlight = undefined; }
    },
  });
  // One publication at a time: the evidence slot above and the callers' minute at the key service are both single.
  let queue: Promise<unknown> = Promise.resolve();
  const publish = (body: unknown) => { const run = queue.then(() => publishOnce(body)); queue = run.catch(() => undefined); return run; };
  const accreditor = c.accreditors && accreditorWorkload ? createAccreditorLists(c.accreditors, { now: Date.now, ledger,
    async sign({ tenant, role, keyId, message }) {
      return (await signerOf(tenant, accreditorWorkload, role, keyId, 'ES256_STATUS_SHA256')).sign(message);
    } }) : undefined;
  const routes: Record<string, { role: 'publication' | 'accreditor'; limit: number; answer?: (body: unknown) => Promise<unknown> }> = {
    [ESTATE_PUBLICATION_PATH]: { role: 'publication', limit: 1024 * 1024, answer: publish },
    [ACCREDITOR_LIST_PATH]: { role: 'accreditor', limit: 512 * 1024, ...(accreditor ? { answer: accreditor } : {}) },
  };
  createServer({ requestTimeout: 30_000, headersTimeout: 5_000 }, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'private, no-store');
    try {
      const route = routes[req.url ?? ''];
      const token = /^Bearer ([\w-]{43,256})$/.exec(String(req.headers['x-ap-authorization'] ?? ''))?.[1];
      if (req.method !== 'POST' || !route?.answer || req.headers['content-type'] !== 'application/json' || !token) throw Error('publication_refused');
      // A token answers for its own route only, while its permission is live.
      const seen = createHash('sha256').update(token).digest(), at = Date.now();
      const matched = publicationCallers(read('publication-callers.json')).filter((k) => timingSafeEqual(seen, Buffer.from(k.tokenHash, 'hex')));
      if (matched.length !== 1 || matched[0]!.role !== route.role || matched[0]!.validFrom > at || matched[0]!.expiresAt <= at) throw Error('publication_refused');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) { if ((size += chunk.length) > route.limit) throw Error('publication_refused'); chunks.push(chunk as Buffer); }
      res.end(JSON.stringify(await route.answer(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))))));
    } catch (e) {
      if (e instanceof Error && e.message === 'publication_limit') { res.writeHead(429).end(JSON.stringify({ error: e.message })); return; }
      const unavailable = e instanceof Error && e.message === 'publication_unavailable';
      res.writeHead(unavailable ? 503 : 403).end(JSON.stringify({ error: unavailable ? 'publication_unavailable' : 'publication_refused' }));
    }
  }).listen(estatePublicationPort, '127.0.0.1');
}
// Run only as the process entry: the tests import the ledger and the configuration parser.
if (process.argv[1] && /estate-publication-server\.(?:ts|mjs|js)$/.test(process.argv[1])) main();
