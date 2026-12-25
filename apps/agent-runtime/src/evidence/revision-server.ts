// THE ESTATE REVISION EVIDENCE BROKER'S LISTENER (revision-broker.ts says what it decides and why it exists).
//
// An operator process, beside the other brokers on the operator's machine. One process answers for every estate the
// operator hosts: each estate has its own pins, its own caller token and its own rows in the ledger. It holds no
// private key: the evidence key stays in the operator's key vault and signs through the machine's assigned identity
// (managed-es256.ts). Loopback only, port 8799; an estate's Worker reaches it through a private VPC service on the
// operator's tunnel, never a public address.
//
//   POST /v1/estate-revision-evidence     x-ap-authorization: Bearer <the estate's caller token>
//        { estate, signingInput, head }   →   200 { evidenceToken }   |   403 { error }   |   503 { error }
//
// Files (owner-only, read at start; a change needs a restart, like the key service's own evidence key file)
//   $REVISION_POLICY_DIR/broker.json     default /etc/ap-estate-revision
//       { managed: { keyUrl, publicKeyJwk, clientId },
//         estates: [ { pins: RevisionBrokerPins, rpcUrl, finalityUrl, callerSha256 } ] }
//   $REVISION_LEDGER                     default /var/lib/ap-estate-revision/ledger.db   (`--initialize` creates it)
//
// `--check` parses the configuration and exits. Nothing here writes a log line that carries a token or a request body.
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { finalitySource, jsonRpc, pinnedChainPort } from '@ap-home/shared/verified-chain';
import { createManagedEs256, type ManagedSigningOptions } from './managed-es256.js';
import { createRevisionBroker, ledgerAllows, REVISION_EVIDENCE_PATH, revisionBrokerPins, type RevisionBrokerPins } from './revision-broker.js';

export const REVISION_BROKER_PORT = 8799;
const STATUS_READ = [{ type: 'function', name: 'getBytes32Property', stateMutability: 'view', inputs: [{ name: 'subject', type: 'address' }, { name: 'predicate', type: 'bytes32' }], outputs: [{ type: 'bytes32' }] }] as const;
function must(ok: unknown): asserts ok { if (!ok) throw Error('revision_broker_not_configured'); }

/** The ledger over SQLite: one row per evidence token, by estate. */
export function revisionLedger(db: DatabaseSync, estate: string, initialize = false) {
  db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000');
  if (initialize) db.exec('CREATE TABLE IF NOT EXISTS revisions (estate TEXT NOT NULL, sequence INTEGER NOT NULL, issued_at INTEGER NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL) STRICT');
  const last = db.prepare('SELECT sequence, issued_at FROM revisions WHERE estate = ? ORDER BY sequence DESC, issued_at DESC LIMIT 1');
  const recent = db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE estate = ? AND at > ?');
  const insert = db.prepare('INSERT INTO revisions (estate, sequence, issued_at, digest, at) VALUES (?,?,?,?,?)');
  return {
    advance(entry: { sequence: number; issuedAt: number; digest: string; at: number; maxPerHour: number }): boolean {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = last.get(estate) as { sequence: number; issued_at: number } | undefined;
        const n = Number((recent.get(estate, entry.at - 3600) as { n: number }).n);
        if (!ledgerAllows(row ? { sequence: Number(row.sequence), issuedAt: Number(row.issued_at) } : null, n, entry)) { db.exec('ROLLBACK'); return false; }
        insert.run(estate, entry.sequence, entry.issuedAt, entry.digest, entry.at);
        db.exec('COMMIT');
        return true;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

interface EstateEntry { pins: RevisionBrokerPins; rpcUrl: string; finalityUrl: string; callerSha256: string }
export function revisionBrokerConfig(text: string): { managed: ManagedSigningOptions; estates: EstateEntry[] } {
  const c = JSON.parse(text) as { managed: ManagedSigningOptions; estates: EstateEntry[] };
  must(c && Object.keys(c).sort().join() === 'estates,managed' && Array.isArray(c.estates) && c.estates.length >= 1 && c.estates.length <= 64);
  for (const e of c.estates) {
    must(e && Object.keys(e).sort().join() === 'callerSha256,finalityUrl,pins,rpcUrl' && /^[0-9a-f]{64}$/.test(e.callerSha256) &&
      [e.rpcUrl, e.finalityUrl].every((u) => typeof u === 'string' && /^https:\/\/[^\s?#]+$/.test(u)));
    revisionBrokerPins(e.pins);
  }
  // One estate, one caller, one issuer, one revision key.
  for (const pick of [(e: EstateEntry) => e.pins.estate, (e: EstateEntry) => e.callerSha256, (e: EstateEntry) => e.pins.issuer, (e: EstateEntry) => e.pins.keyId, (e: EstateEntry) => e.pins.publicationKeyId])
    must(new Set(c.estates.map(pick)).size === c.estates.length);
  return c;
}

function main() {
  process.umask(0o077);
  const dir = process.env.REVISION_POLICY_DIR ?? '/etc/ap-estate-revision';
  const dbPath = process.env.REVISION_LEDGER ?? '/var/lib/ap-estate-revision/ledger.db';
  must(isAbsolute(dir) && isAbsolute(dbPath));
  if (process.argv[2] === '--initialize') {
    closeSync(openSync(dbPath, 'wx', 0o600));
    const db = new DatabaseSync(dbPath);
    revisionLedger(db, '', true);
    db.close();
    return;
  }
  const config = revisionBrokerConfig(readFileSync(join(dir, 'broker.json'), 'utf8'));
  const signer = createManagedEs256(config.managed);
  if (process.argv[2] === '--check') return;
  must(statSync(dbPath).isFile());
  const db = new DatabaseSync(dbPath);
  const estates = config.estates.map((e) => {
    const [, , address] = e.pins.issuer.split(':') as [string, string, `0x${string}`];
    const town = pinnedChainPort({ chainId: e.pins.chainId, epoch: e.pins.townEpoch, rpc: jsonRpc(e.rpcUrl), finality: finalitySource({ url: e.finalityUrl }) });
    return { caller: Buffer.from(e.callerSha256, 'hex'), estate: e.pins.estate, answer: createRevisionBroker(e.pins, {
      now: Date.now, signer, ledger: revisionLedger(db, e.pins.estate),
      readCommitment: () => town.readAtHead<`0x${string}`>({ address: e.pins.resolver, abi: STATUS_READ, functionName: 'getBytes32Property', args: [address, e.pins.predicate] }),
    }) };
  });
  createServer({ requestTimeout: 20_000, headersTimeout: 5_000 }, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'private, no-store');
    try {
      const token = /^Bearer ([\w-]{43,128})$/.exec(String(req.headers['x-ap-authorization'] ?? ''))?.[1];
      if (req.method !== 'POST' || req.url !== REVISION_EVIDENCE_PATH || req.headers['content-type'] !== 'application/json' || !token) throw Error('revision_refused');
      const seen = createHash('sha256').update(token).digest();
      const matched = estates.filter((e) => timingSafeEqual(seen, e.caller));
      if (matched.length !== 1) throw Error('revision_refused');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) { if ((size += chunk.length) > 16 * 1024) throw Error('revision_refused'); chunks.push(chunk as Buffer); }
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as { estate?: unknown };
      // A caller's token answers for its own estate only.
      if (body?.estate !== matched[0]!.estate) throw Error('revision_refused');
      res.end(JSON.stringify(await matched[0]!.answer(body)));
    } catch (e) {
      const unavailable = e instanceof Error && e.message === 'revision_unavailable';
      res.writeHead(unavailable ? 503 : 403).end(JSON.stringify({ error: unavailable ? 'revision_unavailable' : 'revision_refused' }));
    }
  }).listen(REVISION_BROKER_PORT, '127.0.0.1');
}
// Run only as the process entry: the tests import the ledger and the configuration parser.
if (process.argv[1] && /revision-(?:server|broker)\.(?:ts|mjs|js)$/.test(process.argv[1])) main();
