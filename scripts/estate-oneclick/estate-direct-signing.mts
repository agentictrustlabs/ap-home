// THE DIRECT ARRANGEMENT for an estate's own credentials (Ring 0 spec 465 §6.2.3; decision register K44, K56):
// the plans of four steps, pure. run.mts executes them.
//
//   release-signer    ONCE per key service, the operator's. The release signer is one process on the operator's
//                     host for every estate (apps/agent-runtime/src/evidence/release-server.ts). This step keeps
//                     its public record (the two authorities with their managed keys, one row per estate) and
//                     writes the two things the operator installs: the process's configuration file, and the key
//                     service's evidence entries with the tenants each key is accepted for.
//   publication-keys  per estate, only for an estate whose three status keys are not in the operator's pins yet:
//                     the revision key at the shared key service, and `publication.keys` in the pins.
//   issuance-signer   per estate. Three callers at the shared key service, each for one signing purpose; the
//                     estate's row for the release signer; the estate's signer Worker
//                     (apps/agent-runtime/src/evidence/estate-signer-worker.ts). ADDITIVE: nothing asks it yet.
//   signing-route     per estate, `--to direct` or `--to station`. The estate's record, the vault's publisher
//                     binding and the authority Worker's binding move together, and the two Workers are deployed.
//                     For a new estate, --initial records the direct route before either Worker has a binding.
//
// Per estate this arrangement adds no process, port, network service or key on the operator's host: one row.
import { createHash } from 'node:crypto';
import { varsBlock, workerFlags, type EstateIssuanceRecord } from './estate-issuance-steps.mts';
import type { ManagedKeyPin, OperatorIssuerPins } from './estate-issuer-steps.mts';
import { operatorCmd, type Kms } from './kms.mts';

export const ESTATE_DIRECT_STEPS = ['release-signer', 'publication-keys', 'issuance-signer', 'signing-route'] as const;
export type EstateDirectStep = (typeof ESTATE_DIRECT_STEPS)[number];
export const ESTATE_DIRECT_STEP_EFFECTS: Record<EstateDirectStep, { reads: string; changes: string }> = {
  'release-signer': { reads: 'the operator\'s pins (the two authorities\' issuer and audience, the release signer\'s managed keys and network service), estates/release-signer.json',
    changes: 'estates/release-signer.json. With --out <dir> it writes release.json (the process\'s configuration) and key-service.json (the evidence entries and their tenants) there for the operator. It installs nothing.' },
  'publication-keys': { reads: 'the estate\'s declaration and runtime settings; the operator\'s pins; the key service\'s status for the estate\'s tenant',
    changes: 'key service WRITES, only when absent and only in the estate\'s own tenant: the revision key (which opens the temporary way out) and the revision caller, with its token into the custody file; the operator\'s pins file (`publication.keys`, and that entry out of `placeholders`).' },
  'issuance-signer': { reads: 'the estate\'s declaration, issuance record and runtime settings; the operator\'s pins (direct block); the key service\'s status',
    changes: 'key service WRITES: up to three callers in the estate\'s tenant (four with accreditors), and their tokens into the custody file; one row in estates/release-signer.json (and, with --out <dir>, the two files the operator installs); the estate\'s signer Worker and its secrets; the issuance record (`signer`). Nothing asks the signer after this step.' },
  'signing-route': { reads: 'the estate\'s issuance record, the vault\'s settings, the authority Worker\'s settings file, the operator\'s pins',
    changes: 'with --initial, only the issuance record for a new direct installation. Otherwise the issuance record (`signing`), the vault\'s ESTATE_PUBLICATION binding and ESTATE_SIGNING, the authority Worker\'s issuing-signature binding and BROKER_STATION; one deploy each of the vault and the authority Worker.' },
};

const ID = /^[a-z][a-z0-9-]{1,30}$/;
const TENANT = /^[a-z][a-z0-9-]{1,62}$/;
const SERVICE = /^[a-z0-9-]{1,63}$/;
const SHA = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const FACET = /^issuer-key:[A-Za-z0-9_.:-]{1,189}$/;
const PUBLICATION = /^issuer-publication:[A-Za-z0-9._:-]{1,190}$/;
function need(ok: unknown, why: string): asserts ok { if (!ok) throw Error(why); }
const httpsOrigin = (u: unknown): u is string => { try { return typeof u === 'string' && u.startsWith('https://') && new URL(u).origin === u; } catch { return false; } };
type Jwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string };
const point = (j: unknown): j is Jwk => !!j && typeof j === 'object' && Object.keys(j).sort().join() === 'crv,kty,x,y' && (j as Jwk).kty === 'EC' && (j as Jwk).crv === 'P-256' &&
  [(j as Jwk).x, (j as Jwk).y].every((c) => typeof c === 'string' && /^[\w-]{43}$/.test(c));
const noSecret = (text: string) => !/"d"\s*:|Bearer |eyJ[A-Za-z0-9_-]{10,}\./.test(text);

// ── names ─────────────────────────────────────────────────────────────────────────────────────────────────

export const signerNames = (estate: string) => {
  need(ID.test(estate), 'invalid estate id');
  const worker = `${estate}-issuance-signer`;
  return { worker, file: `apps/agent-runtime/wrangler.${worker}.toml`,
    callers: { issue: `${estate}-signer-issue`, status: `${estate}-signer-status`, revision: `${estate}-signer-revision`, accreditor: `${estate}-signer-accreditor` } } as const;
};
/** The estate custody file's entries these steps keep. Names only. */
export const DIRECT_CUSTODY = {
  issue: 'ESTATE_SIGNER_ISSUE_KMS_TOKEN', status: 'ESTATE_SIGNER_STATUS_KMS_TOKEN', revision: 'ESTATE_SIGNER_REVISION_KMS_TOKEN', accreditor: 'ESTATE_SIGNER_ACCREDITOR_KMS_TOKEN',
  release: 'ESTATE_SIGNER_RELEASE_TOKEN',   // the signer Worker -> the release signer
  rpc: 'ISSUANCE_SIGNER_RPC_URL',           // the signer Worker's own chain reader
} as const;
/** The Worker secret each custody entry becomes. */
export const SIGNER_SECRETS = [['RPC_URL', DIRECT_CUSTODY.rpc], ['AKCS_ISSUE_TOKEN', DIRECT_CUSTODY.issue], ['AKCS_STATUS_TOKEN', DIRECT_CUSTODY.status],
  ['AKCS_REVISION_TOKEN', DIRECT_CUSTODY.revision], ['RELEASE_TOKEN', DIRECT_CUSTODY.release]] as const;
export const RELEASE_RECORD_FILE = 'estates/release-signer.json';
/** The two files the operator installs, written under `--out <dir>`: the process's configuration and the key service's entries. */
export const RELEASE_HOST_FILES = { host: 'release.json', keyService: 'key-service.json' } as const;

// ── the callers at the shared key service ─────────────────────────────────────────────────────────────────

export interface SignerCaller { role: 'issue' | 'status' | 'revision' | 'accreditor'; tenant: string; subject: string; purposes: string[]; audiences: string[]; signing: string; evidence: boolean }
/**
 * The signer Worker's callers, each for ONE signing purpose and for this estate's key purposes only:
 *   issue      the vc+jwt facet key, `ES256_ISSUE_SHA256`, and the key service requires issuance evidence of it;
 *   status     the two facet keys, `ES256_STATUS_SHA256` (the key service reads the list itself, no evidence);
 *   revision   the publication key and nothing else, `ES256_STATUS_REVISION_SHA256`: the dedicated caller the key
 *              service requires (its purposes and audiences are exactly the publication key id).
 * A fourth, in the accreditors' tenant, only when this signer also signs accreditor lists.
 */
export function signerCallerPlan(f: { estate: string; tenantId: string; facets: readonly [string, string]; publicationKeyId: string; accreditors?: { tenant: string; purposes: readonly string[] } }): SignerCaller[] {
  const n = signerNames(f.estate).callers;
  need(TENANT.test(f.tenantId) && f.facets.length === 2 && f.facets.every((x) => FACET.test(x)) && f.facets[0] !== f.facets[1] && PUBLICATION.test(f.publicationKeyId), 'the estate\'s key purposes are malformed');
  need(!f.accreditors || (TENANT.test(f.accreditors.tenant) && f.accreditors.tenant !== f.tenantId && f.accreditors.purposes.length >= 1 && f.accreditors.purposes.every((x) => FACET.test(x) && !f.facets.includes(x))), 'the accreditors\' key purposes are malformed, or are the estate\'s own');
  return [
    { role: 'issue', tenant: f.tenantId, subject: n.issue, purposes: [f.facets[0]], audiences: [f.facets[0]], signing: 'ES256_ISSUE_SHA256', evidence: true },
    { role: 'status', tenant: f.tenantId, subject: n.status, purposes: [...f.facets], audiences: [...f.facets], signing: 'ES256_STATUS_SHA256', evidence: false },
    { role: 'revision', tenant: f.tenantId, subject: n.revision, purposes: [f.publicationKeyId], audiences: [f.publicationKeyId], signing: 'ES256_STATUS_REVISION_SHA256', evidence: false },
    ...(f.accreditors ? [{ role: 'accreditor' as const, tenant: f.accreditors.tenant, subject: n.accreditor, purposes: [...f.accreditors.purposes], audiences: [...f.accreditors.purposes], signing: 'ES256_STATUS_SHA256', evidence: false }] : []),
  ];
}

/** The commands for the key service's VM (one `az vm run-command` each). `status` prints one line, `SIGNER {json}`.
 *  A caller's token is minted by kms.mts `mintToken`, as every other caller's is. */
export function signerCallerCommands(k: Kms, plan: readonly SignerCaller[], keyIds: readonly string[]) {
  need(plan.length >= 3 && keyIds.every((x) => UUID.test(x)), 'invalid signer caller plan');
  const op = operatorCmd(k);
  const withEnv = (body: string) => `set -a; . ${k.envFile} 2>/dev/null; set +a\n${body}`;
  const tenants = JSON.stringify([...new Set(plan.map((c) => c.tenant))]), subjects = JSON.stringify(plan.map((c) => c.subject)), ids = JSON.stringify(keyIds);
  // Bounded output: the tenants' state, this plan's callers and the pinned keys' purposes. No token, no key material.
  const select = `import sys,json
d=json.load(sys.stdin); ts=[t for t in d.get("tenants",[]) if t["tenantId"] in ${tenants}]
print("SIGNER "+json.dumps(dict(tenants={t["tenantId"]:t["status"] for t in ts},keys={k["keyId"]:k["purpose"] for t in ts for k in t.get("keys",[]) if k["keyId"] in ${ids}},callers=[dict(tenant=t["tenantId"],subject=c["subject"],status=c["status"],operations=c.get("operations"),purposes=c.get("purposes"),signing=c.get("signingPurposes")) for t in ts for c in t.get("callers",[]) if c["subject"] in ${subjects}])))`;
  return {
    status: withEnv(`${op} status 2>/dev/null | python3 -c '${select}'`),
    bind: Object.fromEntries(plan.map((c) => [c.role, withEnv(`${op} bind-caller --tenant-id ${c.tenant} --issuer ${k.issuer} --subject ${c.subject} --name "${c.subject}" --operations key-public-key,key-sign --purposes ${c.purposes.join(',')} --audiences ${c.audiences.join(',')} --protection-levels CVM_WRAPPED,CVM_DERIVED --signing-purposes ${c.signing}${c.evidence ? ' --require-authority-evidence' : ''} 2>&1 | tail -2`)])) as Record<SignerCaller['role'], string>,
  };
}

export interface SignerKmsState { tenants: Record<string, string>; keys: Record<string, string>; callers: { tenant: string; subject: string; status: string; operations?: string[]; purposes?: string[]; signing?: string[] }[] }
export function parseSignerKmsState(out: string): SignerKmsState {
  const line = out.split('\n').find((l) => l.startsWith('SIGNER '));
  need(line, 'the key service printed no status for the signer\'s callers');
  return JSON.parse(line.slice('SIGNER '.length)) as SignerKmsState;
}
/**
 * What the key service holds, against the plan. `absent` are callers to bind; anything else that is not exactly the
 * plan stops the step: a caller is never widened or rebound in place, and the pinned keys must be in the tenant
 * under the purposes the estate's facets and publication key name.
 */
export function signerCallerWork(st: SignerKmsState, plan: readonly SignerCaller[], keys: { jose: string; sdJwt: string; revision: string }, f: { facets: readonly [string, string]; publicationKeyId: string }): { absent: SignerCaller['role'][] } {
  for (const t of new Set(plan.map((c) => c.tenant))) need(st.tenants[t] === 'ACTIVE', `the shared key service has no active tenant ${t}`);
  need(st.keys[keys.jose] === f.facets[0] && st.keys[keys.sdJwt] === f.facets[1] && st.keys[keys.revision] === f.publicationKeyId,
    'the shared key service does not hold the estate\'s three status keys under their purposes in that tenant: the estate cannot be signed for there');
  const same = (a: readonly string[] | undefined, b: readonly string[]) => !!a && a.length === b.length && [...a].sort().join() === [...b].sort().join();
  const absent: SignerCaller['role'][] = [];
  for (const c of plan) {
    const found = st.callers.filter((x) => x.subject === c.subject);
    if (!found.length) { absent.push(c.role); continue; }
    need(found.length === 1 && found[0]!.tenant === c.tenant && found[0]!.status === 'ACTIVE' && same(found[0]!.purposes, c.purposes) && same(found[0]!.signing, [c.signing]) &&
      !!found[0]!.operations && found[0]!.operations.every((o) => ['key-public-key', 'key-sign', 'key-read', 'status'].includes(o)),
      `the caller ${c.subject} exists at the key service and is not exactly this plan's (one tenant, its purposes, the one signing purpose ${c.signing}): review it there, the build never rebinds it`);
  }
  return { absent };
}

// ── the release signer's public record ────────────────────────────────────────────────────────────────────

export interface ReleaseRow { estate: string; tokenHash: string; validFrom: number; expiresAt: number;
  issuance: { subject: string; issuerKeyId: string; credentialTypes: string[] };
  revision: { tenantId: string; keyId: string; publicationKeyId: string; issuer: string } }
export interface ReleaseAuthority { issuer: string; audience: string; managed: ManagedKeyPin }
/** PUBLIC. `vpcServiceId` is the one private network service every estate's signer Worker binds. */
export interface ReleaseSignerRecord { type: 'ap.release-signer.v1'; vpcServiceId: string; evidence: ReleaseAuthority; revision: ReleaseAuthority; estates: ReleaseRow[] }
const MANAGED = /^https:\/\/[a-z][a-z0-9-]{1,22}[a-z0-9]\.vault\.azure\.net\/keys\/[A-Za-z0-9-]{1,127}\/[a-f0-9]{32}$/;

export function parseReleaseRecord(text: string): ReleaseSignerRecord {
  let r: ReleaseSignerRecord;
  try { r = JSON.parse(text) as ReleaseSignerRecord; } catch { throw Error('the release signer\'s record is not JSON'); }
  need(r?.type === 'ap.release-signer.v1' && Object.keys(r).sort().join() === 'estates,evidence,revision,type,vpcServiceId' && UUID.test(r.vpcServiceId) && Array.isArray(r.estates), 'the release signer\'s record is of another shape');
  for (const a of [r.evidence, r.revision]) need(a && Object.keys(a).sort().join() === 'audience,issuer,managed' && httpsOrigin(a.issuer) && /^[A-Za-z0-9._:-]{1,160}$/.test(a.audience) &&
    a.managed && Object.keys(a.managed).sort().join() === 'clientId,keyUrl,publicKeyJwk' && MANAGED.test(a.managed.keyUrl) && UUID.test(a.managed.clientId) && point(a.managed.publicKeyJwk),
    'an authority names an https issuer, an audience and a managed P-256 key (its versioned address, the host identity that may use it, its public half)');
  need(r.evidence.issuer !== r.revision.issuer && r.evidence.audience !== r.revision.audience && r.evidence.managed.publicKeyJwk.x !== r.revision.managed.publicKeyJwk.x && r.evidence.managed.keyUrl !== r.revision.managed.keyUrl,
    'the two authorities are distinct: issuer, audience and key');
  need(new Set(r.estates.map((e) => e.estate)).size === r.estates.length && r.estates.every((e) => ID.test(e.estate) && SHA.test(e.tokenHash)), 'the release rows are malformed');
  need(noSecret(text), 'the release signer\'s record holds something shaped like a secret');
  return r;
}
/** A new record from the operator's pins. */
export function newReleaseRecord(vpcServiceId: string, evidence: ReleaseAuthority, revision: ReleaseAuthority): ReleaseSignerRecord {
  return parseReleaseRecord(JSON.stringify({ type: 'ap.release-signer.v1', vpcServiceId, evidence, revision, estates: [] }));
}
/** Whether the record is the release signer the operator's pins name: the same service, authorities and keys. */
export const sameReleaseSigner = (record: ReleaseSignerRecord, vpcServiceId: string, evidence: ReleaseAuthority, revision: ReleaseAuthority) => {
  const named = newReleaseRecord(vpcServiceId, evidence, revision);
  return JSON.stringify([record.vpcServiceId, record.evidence, record.revision]) === JSON.stringify([named.vpcServiceId, named.evidence, named.revision]);
};
/** The record with this estate's row added or replaced. Another estate's facet or publication key stops it. */
export function withReleaseRow(record: ReleaseSignerRecord, row: ReleaseRow): ReleaseSignerRecord {
  const others = record.estates.filter((e) => e.estate !== row.estate);
  need(!others.some((e) => e.issuance.issuerKeyId === row.issuance.issuerKeyId || e.revision.publicationKeyId === row.revision.publicationKeyId || e.tokenHash === row.tokenHash ||
    (e.revision.tenantId === row.revision.tenantId && e.revision.keyId === row.revision.keyId)), 'another estate\'s row already names this facet, publication key, revision key or token');
  return parseReleaseRecord(JSON.stringify({ ...record, estates: [...others, row].sort((a, b) => a.estate.localeCompare(b.estate)) }));
}
/** The signer's own view (apps/agent-runtime release-signer.ts `releaseSignerConfig`): each authority by its public half. */
export const releaseConfigOf = (record: ReleaseSignerRecord) => ({
  evidence: { issuer: record.evidence.issuer, audience: record.evidence.audience, publicKeyJwk: record.evidence.managed.publicKeyJwk },
  revision: { issuer: record.revision.issuer, audience: record.revision.audience, publicKeyJwk: record.revision.managed.publicKeyJwk }, estates: record.estates });
/**
 * `release.json` for the operator's host (apps/agent-runtime release-server.ts, `$RELEASE_POLICY_DIR`): the record
 * less its bookkeeping. Adding an estate is this file again with one more row, and a reload of the process.
 */
export const releaseHostConfig = (record: ReleaseSignerRecord) => ({ evidence: record.evidence, revision: record.revision, estates: record.estates });

/** RFC 7638 thumbprint: the `kid` in each token's header, and in the key service's JWKS file. */
export const jwkThumbprint = (j: Jwk) => createHash('sha256').update(JSON.stringify({ crv: j.crv, kty: j.kty, x: j.x, y: j.y })).digest('base64url');
/**
 * What the OPERATOR installs on the key service: the evidence key as one more entry of the `[authority_evidence]`
 * JWKS file, a `[revision_evidence]` block with its own pinned JWKS file, and for EACH key the tenants it is accepted
 * for (faithkms ADR-0014 `key_tenants`): exactly the tenants of the rows. A key so listed is refused for every other
 * tenant on the service. Public values only. The build never reaches the key service's configuration; the service
 * reads it at start, so a new estate's tenant takes effect at the next restart.
 */
export function keyServiceInstall(record: ReleaseSignerRecord) {
  const entry = (j: Jwk) => ({ kty: j.kty, crv: j.crv, x: j.x, y: j.y, kid: jwkThumbprint(j), alg: 'ES256', use: 'sig' });
  const tenants = [...new Set(record.estates.map((e) => e.revision.tenantId))].sort();
  const evidence = entry(record.evidence.managed.publicKeyJwk), revision = entry(record.revision.managed.publicKeyJwk);
  const scope = (table: string, kid: string) => tenants.length ? `[${table}.key_tenants]\n"${kid}" = [${tenants.map((t) => `"${t}"`).join(', ')}]\n` : `# [${table}.key_tenants]: no estate yet. Do not install this key before it has a tenant: an unlisted key is accepted for every tenant.\n`;
  return {
    authorityEvidence: { issuer: record.evidence.issuer, audience: record.evidence.audience, addToJwks: evidence, keyTenants: { [evidence.kid]: tenants } },
    revisionEvidence: { issuer: record.revision.issuer, audience: record.revision.audience, jwks: { keys: [revision] }, keyTenants: { [revision.kid]: tenants } },
    /** The lines for the key service's configuration file. The JWKS paths are the operator's. */
    toml: `# [authority_evidence] (existing block): add the key above to its JWKS file, then\n${scope('authority_evidence', evidence.kid)}\n` +
      `[revision_evidence]\nissuer = "${record.revision.issuer}"\naudience = "${record.revision.audience}"\nalgorithms = ["ES256"]\nleeway_secs = 0\n[revision_evidence.jwks]\nfile = { path = "<the new JWKS file holding exactly the revision key above>" }\n${scope('revision_evidence', revision.kid)}`,
  };
}

// ── the estate's revision key (a new estate) ──────────────────────────────────────────────────────────────

export const publicationKeyName = (estate: string) => { need(ID.test(estate), 'invalid estate id'); return `${estate}-issuer-publication`; };
/** The commands for the key service's VM. `status` prints one line, `PUBKEYS {json}`: the tenant's state and, for
 *  each of the three purposes, the ids of the keys that carry it. */
export function publicationKeyCommands(k: Kms, f: { estate: string; tenantId: string; facets: readonly [string, string]; publicationKeyId: string }) {
  need(TENANT.test(f.tenantId) && f.facets.every((x) => FACET.test(x)) && PUBLICATION.test(f.publicationKeyId), 'the estate\'s key purposes are malformed');
  const op = operatorCmd(k);
  const withEnv = (body: string) => `set -a; . ${k.envFile} 2>/dev/null; set +a\n${body}`;
  const purposes = JSON.stringify([...f.facets, f.publicationKeyId]);
  const select = `import sys,json
d=json.load(sys.stdin); ts=[t for t in d.get("tenants",[]) if t["tenantId"]=="${f.tenantId}"]
print("PUBKEYS "+json.dumps(dict(tenant=(ts[0]["status"] if ts else None),keys={p:[k["keyId"] for t in ts for k in t.get("keys",[]) if k["purpose"]==p] for p in ${purposes}})))`;
  return {
    status: withEnv(`${op} status 2>/dev/null | python3 -c '${select}'`),
    create: withEnv(`${op} create-key --tenant-id ${f.tenantId} --name ${publicationKeyName(f.estate)} --kind SIGNING --algorithm P256 --purpose ${f.publicationKeyId} 2>&1 | tail -1`),
  };
}
export interface PublicationKeyState { tenant: string | null; keys: Record<string, string[]> }
export function parsePublicationKeyState(out: string): PublicationKeyState {
  const line = out.split('\n').find((l) => l.startsWith('PUBKEYS '));
  need(line, 'the key service printed no status for the estate\'s status keys');
  return JSON.parse(line.slice('PUBKEYS '.length)) as PublicationKeyState;
}
/**
 * The three key ids, or that the revision key is to be made. The two facet keys must be there, once each, and be the
 * keys the declared facets are over: this step never makes an issuing key (the `issuer` step does, and anchors it).
 */
export function publicationKeyWork(st: PublicationKeyState, f: { tenantId: string; facets: readonly [string, string]; publicationKeyId: string; declared: { jose: string; sdJwt: string } }): { jose: string; sdJwt: string; revision?: string } {
  need(st.tenant === 'ACTIVE', `the shared key service has no active tenant ${f.tenantId}`);
  const one = (purpose: string) => { const ids = st.keys[purpose] ?? []; need(ids.length <= 1 && ids.every((x) => UUID.test(x)), `the tenant holds more than one key under ${purpose}: review it there`); return ids[0]; };
  const jose = one(f.facets[0]), sdJwt = one(f.facets[1]), revision = one(f.publicationKeyId);
  need(jose === f.declared.jose && sdJwt === f.declared.sdJwt, 'the estate\'s two issuing keys are not in that tenant under their facet purposes, or are not the keys the declared facets are over: run the issuer step first');
  return { jose, sdJwt, ...(revision ? { revision } : {}) };
}
/**
 * The operator's pins with `publication.keys` set and no longer marked a stand-in. Keys already there that are not
 * stand-ins must be these: the step never replaces an operator's own value.
 */
export function withPublicationKeys(pinsText: string, keys: Record<'es256-vc-jose' | 'es256-sd-jwt' | 'revision', { akcsKeyId: string; publicKeyJwk: Jwk }>): string {
  const p = JSON.parse(pinsText) as { publication?: { keys?: unknown }; placeholders?: string[] };
  need(p.publication && typeof p.publication === 'object', 'the operator\'s pins have no publication block');
  for (const k of Object.values(keys)) need(UUID.test(k.akcsKeyId) && point(k.publicKeyJwk), 'a status key is a key id and a P-256 public key');
  const standIn = (p.placeholders ?? []).some((x) => x === 'publication' || x === 'publication.keys' || x.startsWith('publication.keys.'));
  need(standIn || p.publication.keys === undefined || JSON.stringify(p.publication.keys) === JSON.stringify(keys), 'the operator\'s pins already name other status keys (publication.keys) and do not mark them as stand-ins');
  p.publication.keys = keys;
  const rest = (p.placeholders ?? []).filter((x) => x !== 'publication.keys' && !x.startsWith('publication.keys.'));
  if (p.placeholders) { if (rest.length) p.placeholders = rest; else delete p.placeholders; }
  return JSON.stringify(p, null, 2) + '\n';
}

const header = (step: string, what: string) => `# GENERATED by scripts/estate-oneclick/run.mts --only ${step}. Do not edit: run the step again.\n# ${what}\n`;
function fill(template: string, replace: Record<string, string>, vars: Record<string, string>, publicFetch: boolean): string {
  let t = template.split('\n').filter((l) => !l.startsWith('#')).join('\n').replace(/^compatibility_flags = .*$/m, workerFlags(publicFetch));
  for (const [from, to] of Object.entries(replace)) { need(t.includes(from), `the template no longer names ${from}`); t = t.split(from).join(to); }
  need(!/replace-/.test(t), 'the template names something this step does not fill');
  const block = `[vars]\n${varsBlock(vars)}\n`;
  t = /^\[\[services\]\]$/m.test(t) ? t.replace(/^\[\[services\]\]$/m, `${block}\n[[services]]`) : `${t.trimEnd()}\n\n${block}`;
  const out = t.replace(/\n{3,}/g, '\n\n').trim() + '\n';
  need(noSecret(out), 'a Worker settings file would hold something shaped like a secret');
  return out;
}
// ── the estate's signer Worker ────────────────────────────────────────────────────────────────────────────

export interface SignerFacts {
  estate: string;
  kmsBaseUrl: string;
  tenantId: string;
  /** `stationAuthorityOf(...).authority.pins`: the issue checker's pins as the station holds them. */
  authorityPins: Record<string, unknown> & { estate: string; evidence: { issuer: string; audience: string } };
  /** `issuerHostPlan(...).station.publication`, made with the signer's tenant. */
  publication: { pins: Record<string, unknown> & { estate: string; tenantId: string; evidence: { issuer: string; audience: string } }; keys: unknown };
  release: ReleaseSignerRecord;
  /** The callers' window, Unix seconds, and the digests of the two tokens that ask: the authority Worker's
   *  `BROKER_CALLER` and the vault's `ESTATE_PUBLICATION_TOKEN`. The same tokens the station pins. */
  callers: { validFrom: number; expiresAt: number };
  issueCallerSha256: string;
  publicationCallerSha256: string;
  accreditors?: { tenant: string; maxPerHour: number; entries: { account: string; keyId: string; role: string }[]; callerSha256: string[] };
}
/** `SIGNER_CONFIG` (apps/agent-runtime/src/evidence/estate-signer.ts `estateSignerConfig`). Public values only. */
export function signerConfigOf(f: SignerFacts) {
  need(ID.test(f.estate) && httpsOrigin(f.kmsBaseUrl) && TENANT.test(f.tenantId), 'the signer needs the estate, the shared key service\'s address and the tenant');
  need(f.authorityPins.estate === f.estate && f.publication.pins.estate === f.estate && f.publication.pins.tenantId === f.tenantId, 'the pins are for another estate or tenant');
  // The two authorities are the release signer's, and the pins must already name them: the standing wire carries the
  // issuance audience, and the revision approval's issuer and audience are what the key service verifies.
  need(f.authorityPins.evidence.issuer === f.release.evidence.issuer && f.authorityPins.evidence.audience === f.release.evidence.audience,
    'the operator\'s issuance evidence (issuance.evidence) is not the release signer\'s: both must name the shared key service\'s [authority_evidence]');
  need(f.publication.pins.evidence.issuer === f.release.revision.issuer && f.publication.pins.evidence.audience === f.release.revision.audience,
    'the operator\'s revision evidence (publication.evidence) is not the release signer\'s: both must name the shared key service\'s [revision_evidence]');
  need(SHA.test(f.issueCallerSha256) && SHA.test(f.publicationCallerSha256) && new Set([f.issueCallerSha256, f.publicationCallerSha256, ...(f.accreditors?.callerSha256 ?? [])]).size === 2 + (f.accreditors?.callerSha256.length ?? 0), 'the callers\' tokens must be distinct');
  need(Number.isSafeInteger(f.callers.validFrom) && Number.isSafeInteger(f.callers.expiresAt) && f.callers.validFrom > 0 && f.callers.validFrom < f.callers.expiresAt && f.callers.expiresAt < 1e11, 'the callers\' window is in Unix seconds');
  const window = (tokenHash: string) => ({ tokenHash, validFrom: f.callers.validFrom, expiresAt: f.callers.expiresAt });
  const { baseUrl: _listener, evidence, ...pins } = f.authorityPins as Record<string, unknown> & { evidence: { issuer: string; audience: string } };
  return {
    kms: { baseUrl: f.kmsBaseUrl },
    callers: { issue: window(f.issueCallerSha256), publication: window(f.publicationCallerSha256), ...(f.accreditors ? { accreditors: f.accreditors.callerSha256.map(window) } : {}) },
    issue: { ...pins, tenantId: f.tenantId, evidence: { issuer: evidence.issuer, audience: evidence.audience } },
    publication: f.publication,
    ...(f.accreditors ? { accreditors: { tenant: f.accreditors.tenant, maxPerHour: f.accreditors.maxPerHour, entries: f.accreditors.entries } } : {}),
  };
}
/** Cloudflare's limit for one Worker variable: 5 KB. AP1's approved setting is 5,112 bytes and stays as it was approved. */
const VARIABLE_BYTES = 5120;
/** `SIGNER_CONFIG` as text. One that would not fit a Worker variable states what its types share once
 *  (`issue.sharedBadge`, estate-signer.ts); one that fits is written exactly as before. */
export function signerConfigText(config: ReturnType<typeof signerConfigOf>, limit = VARIABLE_BYTES): string {
  const full = JSON.stringify(config);
  if (Buffer.byteLength(full) <= limit) return full;
  const issue = config.issue as Record<string, unknown>, types = issue.types as { badge: Record<string, unknown> }[];
  const same = Object.entries(types[0]!.badge).filter(([k, v]) => types.every((t) => JSON.stringify(t.badge[k]) === JSON.stringify(v)));
  const text = JSON.stringify({ ...config, issue: { ...issue, sharedBadge: Object.fromEntries(same),
    types: types.map((t) => ({ ...t, badge: Object.fromEntries(Object.entries(t.badge).filter(([k]) => !same.some(([s]) => s === k))) })) } });
  need(Buffer.byteLength(text) <= limit, 'the signer\'s configuration does not fit one Worker variable');
  return text;
}
/** The estate's row at the release signer, from the same facts. `signedTypes` are the type names the facet signs. */
export function releaseRowOf(f: SignerFacts, releaseTokenSha256: string, signedTypes: readonly string[]): ReleaseRow {
  const p = f.publication.pins as unknown as { issuer: string; keyId: string; publicationKeyId: string };
  const a = f.authorityPins as unknown as { subject: string; keyId: string };
  need(SHA.test(releaseTokenSha256) && signedTypes.length >= 1, 'the release row needs the signer\'s token digest and the signed type names');
  return { estate: f.estate, tokenHash: releaseTokenSha256, validFrom: f.callers.validFrom, expiresAt: f.callers.expiresAt,
    issuance: { subject: a.subject, issuerKeyId: a.keyId, credentialTypes: [...signedTypes] },
    revision: { tenantId: f.tenantId, keyId: p.keyId, publicationKeyId: p.publicationKeyId, issuer: p.issuer } };
}
/** `[[services]]` to the runtime's `AccountEmailKeyHolder` (apps/agent-runtime/src/account-email/key-worker.ts), or nothing. */
export function accountEmailBinding(runtime: string | undefined): string {
  if (runtime === undefined) return '';
  need(SERVICE.test(runtime), 'the account-only email key names a Worker');
  return `\n[[services]]\nbinding = "ACCOUNT_EMAIL_KEY"\nservice = "${runtime}"\nentrypoint = "AccountEmailKeyHolder"\n`;
}
export function signerWorkerConfig(f: { estate: string; template: string; config: ReturnType<typeof signerConfigOf>; townFinalityService: string; releaseVpcServiceId: string; townEpoch: string; publicFetch: boolean;
  /** Account-only Email Verified (docs/runbooks/account-only-email.md): the runtime Worker whose key entrypoint this signer may ask. Absent: no such binding. */
  accountEmailRuntime?: string }): string {
  const n = signerNames(f.estate);
  need(SERVICE.test(f.townFinalityService) && UUID.test(f.releaseVpcServiceId) && n.worker !== f.townFinalityService && !!f.townEpoch && f.townEpoch.length <= 128, 'the signer\'s bindings are malformed');
  return header(`issuance-signer for ${f.estate}`, 'The estate\'s signer: src/evidence/estate-signer-worker.ts. Private: no route, no workers.dev host.') +
    fill(f.template, { 'replace-estate-signer': n.worker, 'replace-town-finality': f.townFinalityService, 'replace-release-vpc-service': f.releaseVpcServiceId },
      { SIGNER_CONFIG: signerConfigText(f.config), TOWN_EPOCH: f.townEpoch }, f.publicFetch) + accountEmailBinding(f.accountEmailRuntime);
}

// ── the route ─────────────────────────────────────────────────────────────────────────────────────────────

/** The record after `signing-route`: `direct` only once the signer is installed; `station` removes the word. */
export function routedRecord(record: EstateIssuanceRecord, to: 'direct' | 'station'): EstateIssuanceRecord {
  need(to === 'direct' || to === 'station', 'signing-route takes --to direct or --to station');
  if (to === 'direct') { need(record.signer, 'the estate\'s signer Worker is not installed: run issuance-signer first'); return { ...record, signing: 'direct' }; }
  const { signing: _was, ...rest } = record;
  return rest;
}

/** A new direct installation has no station, authority file or publisher to migrate.
 * Only record its route after issuance-signer has installed this estate's signer. */
export function initialDirectRecord(record: EstateIssuanceRecord, input: {
  operator: OperatorIssuerPins; release: ReleaseSignerRecord; issuer: string; chainId: number;
  hostConfigured: boolean; authorityConfigured: boolean; now: number;
}): EstateIssuanceRecord {
  const { operator, release, issuer, chainId, now } = input;
  need(!input.hostConfigured && !input.authorityConfigured, 'an existing authority or issuer host must use signing-route without --initial');
  need(operator.direct && operator.issuance && !operator.issuance.vpcServiceId && !operator.publication.vpcServiceId, '--initial needs direct signing pins without station services');
  const { tenantId, release: pins } = operator.direct;
  const next = routedRecord(record, 'direct');
  need(record.signer?.worker === signerNames(record.estate).worker && record.signer.tenantId === tenantId &&
    record.signer.release === pins.vpcServiceId, 'the installed signer does not match the estate, tenant or release service');
  need(sameReleaseSigner(release, pins.vpcServiceId,
    { issuer: operator.issuance.evidence.issuer, audience: operator.issuance.evidence.audience, managed: pins.evidence },
    { ...operator.publication.evidence, managed: pins.revision }), 'the release signer does not match the operator pins');
  const row = release.estates.find((entry) => entry.estate === record.estate);
  need(row && row.issuance.subject === issuer && row.revision.issuer === `eip155:${chainId}:${issuer}` &&
    row.revision.tenantId === tenantId && row.revision.keyId === operator.publication.keys.revision.akcsKeyId &&
    row.validFrom <= now && now < row.expiresAt, 'no current release row for this estate, chain, issuer and revision key');
  need(record.standing && record.standing.approver === record.approver?.address && record.standing.validUntil > now,
    'a current standing wire to the approver is required');
  return next;
}
