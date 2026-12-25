// Test support for the direct arrangement (Ring 0 spec 465 §6.2.3): the estate's signer Worker over a real SQLite
// ledger, and the operator's release signer with two keys made here. Everything above the key service and the
// chain reads is the real code. In an installation the two release keys are managed keys only the operator's host
// can use, and the binding is the shared private network service to that host.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import { createReleaseSigner, releaseClient, releaseSignerRequest, type ReleaseEstateRow, type ReleaseSignerConfig } from '../../src/evidence/release-signer.js';
import { ESTATE_CREDENTIAL_TYPES } from '../../src/estate-credential-types.js';
import { issuanceChain } from './issuance-chain.js';
import { createEstateSigner, signerLedger, type EstateSignerConfig, type EstateSignerPorts, type SignerSql } from '../../src/evidence/estate-signer.js';

export const tokenHashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const bare = (k: LocalEs256Signer) => { const { x, y } = k.publicJwk() as { x: string; y: string }; return { kty: 'EC' as const, crv: 'P-256' as const, x, y }; };

/** `DurableObjectState.storage.sql`, over Node's SQLite. */
export function sqlOver(db: DatabaseSync): SignerSql {
  return { exec(query, ...bindings) {
    const statement = db.prepare(query);
    if (/^\s*SELECT/i.test(query)) { const rows = statement.all(...bindings as never[]) as Record<string, unknown>[]; return { toArray: () => rows }; }
    statement.run(...bindings as never[]);
    return { toArray: () => [] };
  } };
}

export const RELEASE_EVIDENCE = { issuer: 'https://evidence.example', audience: 'key-service' };
export const RELEASE_REVISION = { issuer: 'https://revision-evidence.example', audience: 'key-service-revision' };

/** The release signer with its two keys, and the binding an estate's signer Worker holds to it. */
export function releaseFixture(now: () => number, rows: Omit<ReleaseEstateRow, 'tokenHash' | 'validFrom' | 'expiresAt'>[], evidenceKey = LocalEs256Signer.generate(),
  revisionKey = LocalEs256Signer.generate()) {
  const tokens = rows.map((_, i) => 'R' + String(i).repeat(47));
  const config: ReleaseSignerConfig = {
    evidence: { ...RELEASE_EVIDENCE, publicKeyJwk: bare(evidenceKey) }, revision: { ...RELEASE_REVISION, publicKeyJwk: bare(revisionKey) },
    estates: rows.map((row, i) => ({ ...row, tokenHash: tokenHashOf(tokens[i]!), validFrom: now() - 100, expiresAt: now() + 86_400 })),
  };
  const state = { down: false, asked: [] as { path: string; body: unknown }[] };
  const signer = createReleaseSigner(config, { now, evidence: { sign: async (m) => { if (state.down) throw Error('away'); return evidenceKey.sign(m); } },
    revision: { sign: async (m) => { if (state.down) throw Error('away'); return revisionKey.sign(m); } } });
  const binding = { fetch: async (request: Request) => {
    state.asked.push({ path: new URL(request.url).pathname, body: await request.clone().json() });
    return releaseSignerRequest(request, () => signer);
  } };
  return { config, signer, binding, tokens, state, evidenceKey, evidenceJwk: bare(evidenceKey), revisionJwk: bare(revisionKey), client: (i = 0) => releaseClient(binding, tokens[i]) };
}

/** The estate's signer over a fresh ledger. `callers` are the tokens of the authority Worker and the vault. */
export function directSigner(config: Omit<EstateSignerConfig, 'callers' | 'kms'>, tokens: { issue: string; publication: string; accreditors?: string[] }, at: () => number,
  ports: Omit<EstateSignerPorts, 'ledger' | 'now'>) {
  const db = new DatabaseSync(':memory:');
  const window = (token: string) => ({ tokenHash: tokenHashOf(token), validFrom: Math.floor(at() / 1000) - 100, expiresAt: Math.floor(at() / 1000) + 86_400 });
  const full: EstateSignerConfig = { ...config, kms: { baseUrl: 'https://keys.example' },
    callers: { issue: window(tokens.issue), publication: window(tokens.publication), accreditors: (tokens.accreditors ?? []).map(window) } };
  const ledger = signerLedger(sqlOver(db), config.publication.pins.estate, () => Math.floor(at() / 1000));
  const fetch = createEstateSigner(full, { ...ports, now: at, ledger });
  return { fetch, db, ledger, config: full,
    /** A service binding as the vault's client uses one: `fetch(url, init)`. */
    service: { fetch: async (input: string | Request, init?: RequestInit) => fetch(input instanceof Request ? input : new Request(input, init)) } };
}

/** Issue pins for an estate, as the signer's configuration carries them (no key service address, no managed key). */
export function issuePinsFixture(input: { estate: string; chainId: number; issuer: `0x${string}`; homeOrigin: string; keyId: string; akcsKeyId: string; tenantId: string;
  publicKeyJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string } }) {
  const a = (n: string) => ('0x' + n.repeat(40)) as `0x${string}`;
  const enforcers = { delegationManager: a('a'), digestBinding: a('b'), timestamp: a('c'), allowedMethods: a('d'), allowedTargets: a('e'), value: a('f') };
  const chain = issuanceChain({ chainId: input.chainId, issuer: input.issuer, homeOrigin: input.homeOrigin, issuerKeyId: input.keyId, audience: RELEASE_EVIDENCE.audience, enforcers });
  return { estate: input.estate, tenantId: input.tenantId, chainId: input.chainId, subject: input.issuer, actor: a('5'), keyId: input.keyId, enforcers,
    types: Object.values(ESTATE_CREDENTIAL_TYPES).map((row) => ({ credentialType: row.typeId, akcsKeyId: input.akcsKeyId,
      badge: { estate: input.estate, homeOrigin: input.homeOrigin, ...row.profile(input.homeOrigin).pins, publicKeyJwk: input.publicKeyJwk } })),
    standing: chain.built.pins, evidence: RELEASE_EVIDENCE };
}
