// Standalone Azure VM service. Never import this entrypoint in a Worker.
// Run under an isolated identity with a separate, operator-maintained policy mount.
import { readFileSync, openSync, closeSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { createAkcsEs256Signer, loadSecret, staticTokenProvider } from '@agenticprimitives/key-custody';
import { createManagedEs256 } from './managed-es256.js';
import { authorityConfig, createEvidenceAuthority } from './authority.js';
import { evidenceLedger } from './ledger.js';
import { liveChecks } from './chain.js';
import { grantSource, issuerGrant } from './grants.js';

process.umask(0o077);
const root = process.env.EVIDENCE_POLICY_DIR ?? '';
const database = process.env.EVIDENCE_LEDGER ?? '';
if (!isAbsolute(root) || !isAbsolute(database)) throw Error('evidence_paths_required');
if (process.argv[2] === '--initialize') {
  closeSync(openSync(database, 'wx', 0o600));
  const db = new DatabaseSync(database);
  evidenceLedger(db, true);
  db.close();
  process.exit(0);
}
const file = (name: string) => readFileSync(join(root, name), 'utf8');
const read = (name: string) => JSON.parse(file(name));
const https = z.url({ protocol: /^https$/ }).refine(value => {
  const url = new URL(value);
  return !(url.username || url.password || url.hash);
});
const settings = z.strictObject({
  rpc: https, validator: z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(v => v as `0x${string}`),
  akcs: https.refine(v => new URL(v).origin === v), keyUrl: https, clientId: z.string(), grants: grantSource,
  publicKeyJwk: z.strictObject({ kty: z.literal('EC'), crv: z.literal('P-256'), x: z.string(), y: z.string() }),
}).parse(read('deployment.json'));
const config = () => authorityConfig.parse(read('authority.json'));
const pinned = config();
// A static grant directory cannot confirm current estate custody or accreditation.
if (pinned.facets.some(f => f.kind === 'estate-membership') && settings.grants.source !== 'issuer')
  throw Error('live_estate_approver_required');
const signer = createManagedEs256(settings);
const state = evidenceLedger(new DatabaseSync(database));
const release = createEvidenceAuthority({
  ...state, signer, now: () => Math.floor(Date.now() / 1000),
  // Only caller rotation may happen in place. Rebind the instance when
  // changing chain contracts, tenant or evidence issuer configuration.
  config: () => {
    const updated = config();
    if (JSON.stringify({ ...updated, callers: [] }) !== JSON.stringify({ ...pinned, callers: [] }))
      throw Error('deployment_changed');
    return updated;
  },
  checks: role => liveChecks(pinned, settings.rpc, settings.validator, role),
  grant: (id, intent) => settings.grants.source === 'directory'
    ? Promise.resolve(read('grants/' + id + '.json'))
    : issuerGrant(settings.grants.origin, file('grant.token').trim(), id, intent),
  deviceGrant: async binding => read('devices/' + binding + '.json'),
  async device(keyId) {
    return createAkcsEs256Signer({
      baseUrl: settings.akcs, tenantId: pinned.tenantId,
      tokenProvider: staticTokenProvider(loadSecret(file('holder.token').trim())),
      acceptedProtectionLevels: ['CVM_WRAPPED', 'CVM_DERIVED'],
    }, { keyId, signingPurpose: 'ES256_SHA256' });
  },
});

createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-type', 'application/json');
  try {
    const bearer = /^Bearer ([\w-]{43,256})$/.exec(req.headers.authorization ?? '');
    if (!bearer || req.method !== 'POST' || req.url !== '/v1/credential-evidence' ||
        req.headers['content-type'] !== 'application/json') throw Error();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 96 * 1024) throw Error();
      chunks.push(chunk);
    }
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    const result = await release(bearer[1]!, input);
    res.end(JSON.stringify(result));
  } catch {
    // No request, proof, SQL, credential, issuer or upstream error in logs.
    res.writeHead(403).end('{"error":"evidence_denied"}');
  }
}).listen(8791, '127.0.0.1');
