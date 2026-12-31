// THE ESTATE'S KEY VAULT — the town's operator ceremonies on its key custody (AKCS), run unattended after Approve.
//
// These are the SAME commands ap-home `scripts/estate-new.mts` runs for its kms-tenant, kms-callers, kms-keys and
// kms-tokens steps (test/kms.test.mts reads that file and holds the two to the same words). They are restated here,
// rather than driven through estate-new, because for an estate on its owner's own accounts this part runs on the
// TOWN's side, in a checkout that has neither the estate's declaration nor its Worker blocks — which estate-new needs.
//
// Every step asks the CVM what already exists first, so a re-run creates nothing twice. Nothing secret is printed:
// the status line carries names and ids only, and a minted token goes from the CVM's stdout straight to its caller.

import { createHash } from 'node:crypto';
import type { TownProfile } from './town.mts';
import { ESTATE_ISSUER_SUITES, estateIssuerKeyId, estateIssuerKeyName, type EstateIssuerSuite } from '../../apps/shared/src/estate-issuer-names.ts';
import { controlMint, controlOf, controlStatus } from './kms-control-sync.mts';

export type Kms = TownProfile['kms'];
/** Runs one shell script on the CVM and returns its output (az vm run-command … --query value[0].message -o tsv). */
export type CvmRun = (script: string, o?: { secret?: boolean }) => string;

const ID_RE = /^[a-z][a-z0-9-]{1,30}$/;
export const operatorCmd = (k: Kms) => `akcs operator --config ${k.config}`;
const withEnv = (k: Kms, body: string) => `set -a; . ${k.envFile} 2>/dev/null; set +a\n${body}`;

/** `az` arguments that run a script on the town's CVM. */
export const azArgs = (k: Kms, script: string) => ['vm', 'run-command', 'invoke', '-g', k.resourceGroup, '-n', k.vm, '--command-id', 'RunShellScript', '--scripts', script, '--query', 'value[0].message', '-o', 'tsv'];

// Only the operator can set the canonical tenant name. Bind it to the approved
// request including its recipient, so retries cannot redirect vault access.
export function estateTenantLabel(town: string, chain: number, request: {
  id: string; requestId: string; requestedBy: string; ownerKey: { n?: string; e?: string };
}): string {
  if (!town || town === request.id || !Number.isSafeInteger(chain) || chain < 1 ||
      !request.requestId || !request.requestedBy || !request.ownerKey?.n || !request.ownerKey.e)
    throw Error('Missing or conflicting estate custody identity');
  const scope = [town, chain, request.id, request.requestId, request.requestedBy, request.ownerKey.n, request.ownerKey.e];
  return 'estate-' + createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 32);
}

const REQUEST_LABEL = /^estate-[a-f0-9]{32}$/;
/** A tenant made before labels were bound to the request: `<town>/<estate>`, the form the build then wrote. */
const LEGACY_LABEL = /^[a-z][a-z0-9-]{1,40}\/[a-z][a-z0-9-]{1,30}$/;
/** The one label of an estate that predates this builder, read from its own record by `--existing` (existing-estate.mts).
 *  It names a tenant that is there; nothing is ever created under it. */
let existingLabel: string | null = null;
export function acceptExistingTenantLabel(label: string): void {
  if (!LABEL_RE.test(label)) throw Error(`"${label}" is not a tenant label`);
  existingLabel = label;
}
function requireOwner(st: KmsState, label: string) {
  if (!(REQUEST_LABEL.test(label) || LEGACY_LABEL.test(label) || (existingLabel !== null && label === existingLabel)) || !st.tenant ||
      // An operator typed the older tenants' names (`Faithnet` for the tenant `faithnet`): the same word, whatever its case.
      (existingLabel === label ? st.label?.toLowerCase() !== label : st.label !== label))
    throw Error('Key custody did not confirm this estate request. Existing or legacy tenants require operator review.');
}
/**
 * THE OPERATOR'S REVIEW OF A LEGACY TENANT, stated on the command (`ESTATE_REVIEWED_LEGACY_TENANT`). An estate built
 * before its tenant label was bound to the request holds a tenant named `<town>/<estate>`; no request reproduces that
 * label, so every later step refused it. The operator who read the key service's status and knows the tenant is this
 * estate's names it exactly. Only `<this town>/<this estate>` is accepted: never a bare id, another town's tenant or a
 * request label. The key service must still report that very name, and a legacy label never creates a tenant.
 */
export function reviewedLegacyTenantLabel(town: string, id: string, reviewed: string): string {
  if (!town || !id || town === id || reviewed !== `${town}/${id}` || !LEGACY_LABEL.test(reviewed))
    throw Error(`ESTATE_REVIEWED_LEGACY_TENANT must be exactly this estate's legacy tenant label, ${town}/${id}`);
  return reviewed;
}

const LABEL_RE = /^[a-z][a-z0-9-]{1,40}(\/[a-z][a-z0-9-]{1,30})?$/;

/** Every key the build reads from the status line by name, for one estate: the three signing keys and the two issuing
 *  keys. `KmsState.keys` holds these and no other. */
export function statusKeyNames(id: string): string[] {
  return [`${id}-relay`, `${id}-interactions-session`, `${id}-home-gate`, ...ESTATE_ISSUER_SUITES.map((s) => estateIssuerKeyName(id, s)), issuanceApproverNames(id).key];
}

/**
 * KEY A (Ring 0 spec 465 §6.2.3): the estate's issuance approver key. A secp256k1 signing key in the estate's tenant
 * of THIS key service, under a purpose of its own, with one caller (the approver Worker) allowed that purpose and
 * the signing purpose `EIP712` only. It is not one of the estate's issuing keys: those are on the isolated listener.
 */
export const APPROVER_SIGNING_PURPOSES = 'EIP712';
export function issuanceApproverNames(id: string): { key: string; purpose: string; subject: string } {
  if (!ID_RE.test(id)) throw new Error(`"${id}" is not an estate id`);
  return { key: `${id}-issuance-approver`, purpose: `issuance-approver:${id}`, subject: `${id}-issuance-approver` };
}

/**
 * The program the status command pipes the key service's whole status through (python3, on the CVM). It prints ONE
 * line, `KMS {json}`, with what `KmsState` needs for this estate and nothing else. A tenant's key list also holds one
 * `vault-kek-…` key per vault; nobody reads those here, and with them the line outgrew what `az vm run-command`
 * returns (about 4 KB), arrived cut and failed to parse. It holds no single quote: it is passed as `python3 -c '…'`.
 */
export function statusProgram(id: string, tenant = id): string {
  if (!ID_RE.test(id) || !ID_RE.test(tenant)) throw new Error(`"${id}" is not an estate id`);
  const wanted = JSON.stringify(statusKeyNames(id));
  return `import json,sys; d=json.load(sys.stdin); t=[x for x in d.get("tenants",[]) if x["tenantId"]=="${tenant}"]; t=t[0] if t else None; r=[c for c in (t or {}).get("callers",[]) if c["status"]=="ACTIVE" and c["subject"]=="${id}-runtime"]; i=[c.get("signingPurposes") for c in (t or {}).get("callers",[]) if c["status"]=="ACTIVE" and c["subject"]=="${id}-issuer"]; a=[c.get("signingPurposes") for c in (t or {}).get("callers",[]) if c["status"]=="ACTIVE" and c["subject"]=="${id}-issuance-approver"]; w=${wanted}; print("KMS "+json.dumps({"tenant": bool(t), "label": (t or {}).get("name"), "issuerPurposes": i[0] if len(i)==1 else None, "approverPurposes": a[0] if len(a)==1 else None, "callers": [c["subject"] for c in (t or {}).get("callers",[]) if c["status"]=="ACTIVE"], "keys": {x["name"]: x["keyId"] for x in (t or {}).get("keys",[]) if x["name"] in w}, "runtime": ({"callerId": r[0]["callerId"], "signingPurposes": r[0].get("signingPurposes")} if r else None)}))`;
}

export function commands(k: Kms, id: string, tenant = id, label = id) {
  if (!ID_RE.test(id) || !ID_RE.test(tenant)) throw new Error(`"${id}" is not an estate id`);
  if (!LABEL_RE.test(label)) throw new Error(`"${label}" is not a tenant label`);
  const op = operatorCmd(k);
  return {
    // One line, `KMS {json}`: does the tenant exist, which callers are ACTIVE, which of THIS estate's keys exist
    // (name → id). `runtime`: the runtime caller's id and the signing purposes it holds (null from a key service too
    // old to say). Only the keys the build looks up by name are printed (`statusKeyNames`), see `statusProgram`.
    status: withEnv(k, `${op} status 2>/dev/null | python3 -c '${statusProgram(id, tenant)}'`),
    createTenant: withEnv(k, `${op} create-tenant --tenant-id ${tenant} --name "${label}" 2>&1 | tail -2`),
    bindVault: withEnv(k, `${op} bind-caller --tenant-id ${tenant} --issuer ${k.issuer} --subject ${id}-vault --name "${id} vault" --profile estate-vault 2>&1 | tail -1`),
    // Re-bind the runtime caller IN PLACE to the town's list (same caller, same token): how an estate bound before spec
    // 441 W6 loses RAW_32_BYTE_DIGEST and EIP7702_AUTHORIZATION. Needs a key service with `apply-caller-profile
    // --signing-purposes` (faithkms, 2026-12).
    rebindRuntime: (callerId: string) => {
      if (!/^[0-9a-f-]{36}$/.test(callerId)) throw new Error(`"${callerId}" is not a caller id`);
      return withEnv(k, `${op} apply-caller-profile --tenant-id ${tenant} --caller-id ${callerId} --profile estate-runtime --signing-purposes ${k.runtimeSigningPurposes} 2>&1 | tail -1`);
    },
    bindRuntime: withEnv(k, `${op} bind-caller --tenant-id ${tenant} --issuer ${k.issuer} --subject ${id}-runtime --name "${id} agent-runtime" --profile estate-runtime --signing-purposes ${k.runtimeSigningPurposes} 2>&1 | tail -1`),
    // The Home: confined to ONE key (purpose home-gate) and ONE kind of signature (EIP-712). Its gate signs claim
    // tickets and payments; it cannot read, use or sign with the relay or the interactions key (keys.rs checks the
    // caller's purposes against the key's own purpose on every operation).
    bindHome: withEnv(k, `${op} bind-caller --tenant-id ${tenant} --issuer ${k.issuer} --subject ${id}-home --name "${id} home" --operations status,key-read,key-public-key,key-sign --purposes home-gate --audiences urn:mcp:server:person --protection-levels CVM_WRAPPED,CVM_DERIVED --signing-purposes EIP712 2>&1 | tail -1`),
    createSigningKey: (purpose: 'relay' | 'interactions-session' | 'home-gate') =>
      withEnv(k, `${op} create-key --tenant-id ${tenant} --name ${id}-${purpose} --kind SIGNING --purpose ${purpose}`),
    createHomeGateKey: withEnv(k, `${op} create-key --tenant-id ${tenant} --name ${id}-home-gate --kind SIGNING --purpose home-gate 2>&1 | tail -1`),
    createKeys: withEnv(k, `for s in relay interactions-session; do ${op} create-key --tenant-id ${tenant} --name ${id}-$s --kind SIGNING --purpose $s 2>&1 | python3 -c 'import json,sys; t=sys.stdin.read(); i=t.find("{"); d=json.loads(t[i:t.rfind("}")+1]); print(d["purpose"],d["keyId"])' ; done`),
    // Spec 462 B1. Publishing lists needs a dedicated caller scoped to those
    // two facets and one purpose. Credential issuance needs separate accreditation.
    createIssuerKeys: withEnv(k, ESTATE_ISSUER_SUITES.map((s) => `${op} create-key --tenant-id ${tenant} --name ${estateIssuerKeyName(id, s)} --kind SIGNING --algorithm P256 --purpose ${estateIssuerKeyId(id, s)} 2>&1 | tail -1`).join('\n')),
    bindIssuer: withEnv(k, `${op} bind-caller --tenant-id ${tenant} --issuer ${k.issuer} --subject ${id}-issuer --name "${id} issuer" --operations status,key-read,key-public-key,key-sign --purposes ${ESTATE_ISSUER_SUITES.map((s) => estateIssuerKeyId(id, s)).join(',')} --audiences urn:mcp:server:person --protection-levels CVM_WRAPPED,CVM_DERIVED --signing-purposes ${ISSUER_SIGNING_PURPOSES} 2>&1 | tail -2`),
    // Key A and its one caller (`issuanceApproverNames`). The caller reads and signs with that key's purpose and
    // no other, and signs `EIP712` only: a child delegation's digest.
    createApproverKey: withEnv(k, `${op} create-key --tenant-id ${tenant} --name ${issuanceApproverNames(id).key} --kind SIGNING --purpose ${issuanceApproverNames(id).purpose} 2>&1 | tail -1`),
    bindApprover: withEnv(k, `${op} bind-caller --tenant-id ${tenant} --issuer ${k.issuer} --subject ${issuanceApproverNames(id).subject} --name "${id} issuance approver" --operations status,key-read,key-public-key,key-sign --purposes ${issuanceApproverNames(id).purpose} --audiences urn:mcp:server:person --protection-levels CVM_WRAPPED,CVM_DERIVED --signing-purposes ${APPROVER_SIGNING_PURPOSES} 2>&1 | tail -2`),
    mint: (subject: string) => {
      if (!/^[a-z][a-z0-9-]{1,40}$/.test(subject)) throw new Error(`"${subject}" is not a caller subject`);
      return withEnv(k, `akcs dev mint-token --signing-key ${k.signingKey} --kid ${k.kid} --issuer ${k.issuer} --audience ${k.audience} --ttl-secs ${k.tokenTtlSecs} --subject ${subject} 2>/dev/null | tail -1`);
    },
  };
}

/** The bootstrap caller can sign only the two facets’ status lists (spec 462 B1). */
export const ISSUER_SIGNING_PURPOSES = 'ES256_STATUS_SHA256';
// Ring 0 spec 465 §6.2.3: the estate's status REVISION key, like its list keys under 465, is not in this key service.
// It is in the estate's tenant `<estate>-issuer-v1` on the isolated listener, made by the operator and asked only by
// the estate station's publication process on the operator's host. This build makes no key and no caller for it.
/** The key names (after `<id>-`) the issuer step may create — what `withEgress` must know to open the unseal path. */
export const ISSUER_KEY_SUFFIXES = ESTATE_ISSUER_SUITES.map((s) => estateIssuerKeyName('x0', s).slice('x0-'.length));

export interface KmsState {
  /** `keys`: name → key id, for the names in `statusKeyNames(id)` only. Other keys of the tenant are not reported. */
  tenant: boolean; label?: string; callers: string[]; keys: Record<string, string>;
  /** The runtime caller, when bound: its id and the signing purposes it holds (null: the key service does not say). */
  issuerPurposes?: string[] | null;
  /** The issuance approver's caller, when bound: the signing purposes it holds (null: not bound, or not reported). */
  approverPurposes?: string[] | null;
  runtime?: { callerId: string; signingPurposes: string[] | null } | null;
}

/** The purposes no runtime caller may hold: both keys it signs with hold seats (spec 441 W6; spec 448 §P). */
export const RUNTIME_FORBIDDEN_PURPOSES = ['RAW_32_BYTE_DIGEST', 'EIP7702_AUTHORIZATION'] as const;

/**
 * Does the runtime caller hold exactly the town's signing purposes? Pure. `unknown` when the key service does not report
 * a caller's purposes (an older binary) — then nothing is re-bound on a guess. A town list that itself names a forbidden
 * purpose is refused outright: the town would be granting what spec 448 §P forbids.
 */
export function runtimeGrant(st: KmsState, k: Kms): 'unbound' | 'unknown' | 'current' | 'stale' {
  const want = k.runtimeSigningPurposes.split(',').map((x) => x.trim()).filter(Boolean);
  const bad = want.filter((p) => (RUNTIME_FORBIDDEN_PURPOSES as readonly string[]).includes(p) || p === '*');
  if (bad.length) throw new Error(`the town grants its estates' runtime ${bad.join(', ')}: a key that holds a seat never signs those (spec 441 W6)`);
  if (!st.runtime) return 'unbound';
  if (!Array.isArray(st.runtime.signingPurposes)) return 'unknown';
  const have = new Set(st.runtime.signingPurposes);
  return have.size === want.length && want.every((p) => have.has(p)) ? 'current' : 'stale';
}

/** Re-bind the runtime caller to the town's purposes when it holds anything else. Idempotent. Returns what it found. */
export function ensureRuntimeGrant(run: CvmRun, k: Kms, id: string): 'unbound' | 'unknown' | 'current' | 'rebound' {
  const st = readStatus(run, k, id);
  const g = runtimeGrant(st, k);
  if (g !== 'stale') return g;
  run(commands(k, id).rebindRuntime(st.runtime!.callerId));
  const after = readStatus(run, k, id);
  if (runtimeGrant(after, k) !== 'current') throw new Error(`the key custody did not re-bind ${id}-runtime to ${k.runtimeSigningPurposes}`);
  return 'rebound';
}

export function readStatus(run: CvmRun, k: Kms, id: string): KmsState {
  // The control plane (faithkms ADR-0015), where the operator has one: the same facts in under a second.
  const control = controlOf();
  if (control) return controlStatus(control, id, statusKeyNames(id));
  const out = run(commands(k, id).status);
  const line = /^KMS (\{.*\})\s*$/m.exec(out)?.[1];
  if (!line) throw new Error(`the key custody did not report its status:\n${out.trim().slice(-300)}`);
  return JSON.parse(line) as KmsState;
}

/** Tenant, two callers by profile, two signing keys — each only if it is not there yet. Returns the key ids. */
export function ensureKeyVault(run: CvmRun, k: Kms, id: string, label: string): { relay: string; interactions: string } {
  const c = commands(k, id, id, label);
  let st = readStatus(run, k, id);
  if (!st.tenant) {
    if (!REQUEST_LABEL.test(label)) throw Error('Key custody has no tenant for this estate. A reviewed legacy label names an existing tenant and never creates one.');
    run(c.createTenant);
    st = readStatus(run, k, id);
  }
  requireOwner(st, label);
  if (!st.callers.includes(`${id}-vault`)) run(c.bindVault);
  if (!st.callers.includes(`${id}-runtime`)) run(c.bindRuntime);
  st = readStatus(run, k, id);
  requireOwner(st, label);
  if (!st.callers.includes(`${id}-vault`) || !st.callers.includes(`${id}-runtime`)) {
    throw new Error(`the key custody has no tenant ${id} with both callers after creating them — is az signed in as its operator?`);
  }
  // A runtime bound before spec 441 W6 still holds RAW_32_BYTE_DIGEST / EIP7702_AUTHORIZATION: narrowed in place.
  if (runtimeGrant(st, k) === 'stale') ensureRuntimeGrant(run, k, id);
  let relay = st.keys[`${id}-relay`];
  let interactions = st.keys[`${id}-interactions-session`];
  if (!relay || !interactions) {
    const out = run(c.createKeys);
    const ids = Object.fromEntries([...out.matchAll(/(relay|interactions-session)\s+([0-9a-f-]{36})/g)].map((m) => [m[1], m[2]]));
    relay ??= ids.relay;
    interactions ??= ids['interactions-session'];
    // create-key can print log lines (JSON too) before its answer, which hides the ids from the parse above.
    // The keys exist either way — read them back by name.
    if (!relay || !interactions) {
      const after = readStatus(run, k, id);
      relay ??= after.keys[`${id}-relay`];
      interactions ??= after.keys[`${id}-interactions-session`];
    }
  }
  if (!relay || !interactions) throw new Error('could not read both signing key ids back from the key custody');
  return { relay, interactions };
}

/** The Home's caller and its one gate key — each only if it is not there yet. Returns the key id. */
export function ensureHomeGate(run: CvmRun, k: Kms, id: string, label: string): string {
  const c = commands(k, id, id, label);
  let st = readStatus(run, k, id);
  requireOwner(st, label);
  if (!st.callers.includes(`${id}-home`)) run(c.bindHome);
  if (!st.keys[`${id}-home-gate`]) run(c.createHomeGateKey);
  st = readStatus(run, k, id);
  requireOwner(st, label);
  if (!st.callers.includes(`${id}-home`)) throw new Error(`the key custody did not bind the caller ${id}-home`);
  const key = st.keys[`${id}-home-gate`];
  if (!key) throw new Error(`the key custody has no key ${id}-home-gate after creating it`);
  return key;
}

/** Does the approver caller hold exactly `EIP712`? A key service that reports no caller's purposes (akcs 0.1.0) is
 *  accepted only when the operator says so (`AKCS_STATUS_OMITS_PURPOSES=1`, as for the runtime's read-back). */
export function approverGrant(st: KmsState, id: string, omits = process.env.AKCS_STATUS_OMITS_PURPOSES === '1'): 'unbound' | 'current' | 'unknown' | 'wrong' {
  if (!st.callers.includes(issuanceApproverNames(id).subject)) return 'unbound';
  if (!Array.isArray(st.approverPurposes)) return omits ? 'current' : 'unknown';
  return st.approverPurposes.length === 1 && st.approverPurposes[0] === APPROVER_SIGNING_PURPOSES ? 'current' : 'wrong';
}

/** Key A and the approver's caller, each only if it is not there yet. Returns the key id. The key comes first (it
 *  needs the unseal path, `withEgress(…, ['issuance-approver'])`); binding the caller does not. */
export function ensureIssuanceApprover(run: CvmRun, k: Kms, id: string, label: string): string {
  const c = commands(k, id, id, label);
  const names = issuanceApproverNames(id);
  let st = readStatus(run, k, id);
  requireOwner(st, label);
  if (!st.keys[names.key]) run(c.createApproverKey);
  if (!st.callers.includes(names.subject)) run(c.bindApprover);
  st = readStatus(run, k, id);
  requireOwner(st, label);
  const key = st.keys[names.key];
  if (!key) throw new Error(`the key custody has no key ${names.key} after creating it`);
  const grant = approverGrant(st, id);
  if (grant === 'unbound') throw new Error(`the key custody did not bind the caller ${names.subject}`);
  if (grant !== 'current') throw new Error(`the caller ${names.subject} must hold exactly the signing purpose ${APPROVER_SIGNING_PURPOSES}${grant === 'unknown' ? ' (the key service did not report its purposes; AKCS_STATUS_OMITS_PURPOSES=1 accepts that)' : ''}. Review the key service binding.`);
  return key;
}

/** What the issuer step found or made in the key vault. `blocked` names what the key service cannot do yet. */
export type IssuerVault = { keys: Record<EstateIssuerSuite, string>; caller: true } | { keys: Partial<Record<EstateIssuerSuite, string>>; caller: false; blocked: string };

/**
 * The issuer's two keys and its caller — each only if it is not there yet. The keys come first (they need the unseal
 * path, `withEgress(…, ISSUER_KEY_SUFFIXES)`); binding the caller does not. A key service that does not know
 * `ES256_STATUS_SHA256` (its spec 461 W4 release adds it, §8.1) refuses the binding: that is reported as `blocked`,
 * with the key service's words, and nothing is worked around — no other purpose, no raw key.
 */
export function ensureIssuerVault(run: CvmRun, k: Kms, id: string, label: string): IssuerVault {
  const c = commands(k, id, id, label);
  let st = readStatus(run, k, id);
  requireOwner(st, label);
  const missing = () => ESTATE_ISSUER_SUITES.filter((s) => !st.keys[estateIssuerKeyName(id, s)]);
  if (missing().length) {
    const out = run(c.createIssuerKeys);
    st = readStatus(run, k, id);
    requireOwner(st, label);
    if (missing().length) throw new Error(`the key custody did not create ${missing().map((s) => estateIssuerKeyName(id, s)).join(', ')}: ${out.trim().slice(-300)}`);
  }
  const keys = Object.fromEntries(ESTATE_ISSUER_SUITES.map((s) => [s, st.keys[estateIssuerKeyName(id, s)]!])) as Record<EstateIssuerSuite, string>;
  if (!st.callers.includes(`${id}-issuer`)) {
    const out = run(c.bindIssuer);
    st = readStatus(run, k, id);
    requireOwner(st, label);
    if (!st.callers.includes(`${id}-issuer`)) return { keys, caller: false, blocked: issuerBindRefusal(out) };
  }
  if (st.issuerPurposes?.length !== 1 || st.issuerPurposes[0] !== ISSUER_SIGNING_PURPOSES)
    return { keys, caller: false, blocked: 'issuer caller must have exactly ES256_STATUS_SHA256. Review the key service binding.' };
  return { keys, caller: true };
}

/** The key service's words when it would not bind the issuer caller, said for the build's report. Pure. */
export function issuerBindRefusal(out: string): string {
  const said = out.trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 200) ?? '';
  if (/ES256_STATUS_SHA256/.test(out)) return `the key service does not know the purpose ES256_STATUS_SHA256 yet (its spec 461 W4 release adds it)${said ? `: ${said}` : ''}`;
  return `the key service would not bind the issuer caller${said ? `: ${said}` : ''}`;
}

/** Also guard partial retries that skip the initial key-vault step. */
export function mintEstateToken(run: CvmRun, k: Kms, id: string, label: string, subject: string): string {
  const st = readStatus(run, k, id);
  requireOwner(st, label);
  if (subject === id + '-issuer' && (st.issuerPurposes?.length !== 1 || st.issuerPurposes[0] !== ISSUER_SIGNING_PURPOSES))
    throw Error('Issuer caller must have only the status signing purpose');
  if (subject === issuanceApproverNames(id).subject && approverGrant(st, id) !== 'current')
    throw Error('Issuance approver caller must have only the EIP712 signing purpose');
  if (!['vault', 'runtime', 'home', 'issuer', 'issuance-approver'].some(role => subject === `${id}-${role}`) || !st.callers.includes(subject))
    throw Error('Unbound estate caller');
  return mintToken(run, k, id, subject);
}

/**
 * Hosted estate with a vault-backed Home gate. One attestation window for all
 * three keys. Only send non-secret setup commands together. Each batch is
 * sequential on the VM, followed by an authoritative read before proceeding.
 * Tokens are still minted separately, after the temporary network is removed.
 */
export function hostedVault(az: AzRun, run: CvmRun, k: Kms, id: string, label: string) {
  if (!/^estate-[a-f0-9]{32}$/.test(label)) throw Error('Invalid estate request binding');
  const c = commands(k, id, id, label);
  const purposes = ['relay', 'interactions-session', 'home-gate'] as const;
  const batch = (steps: string[]) => {
    if (!steps.length) return;
    const out = run(`bash -eo pipefail <<'AP_PROVISION'
${steps.map(step => `(\n${step}\n) >/dev/null`).join('\n')}
echo AP_PROVISION_DONE
AP_PROVISION`, { secret: true });
    // Azure also returns a message for a command whose guest process failed.
    if (!/^AP_PROVISION_DONE\s*$/m.test(out)) throw Error('Vault setup interrupted. Resume from the last verified state.');
  };
  return withEgress(az, run, k, id, () => {
    let st = readStatus(run, k, id);
    // Never bind a caller until a separate status read confirms this exact request.
    if (!st.tenant) {
      batch([c.createTenant]);
      st = readStatus(run, k, id);
    }
    requireOwner(st, label);
    const grant = runtimeGrant(st, k);
    const setup = [];
    if (!st.callers.includes(id+'-vault')) setup.push(c.bindVault);
    if (!st.callers.includes(id+'-runtime')) setup.push(c.bindRuntime);
    else if (grant === 'stale') setup.push(c.rebindRuntime(st.runtime!.callerId));
    if (!st.callers.includes(id+'-home')) setup.push(c.bindHome);
    if (setup.length) {
      batch(setup);
      st = readStatus(run, k, id);
    }
    const verify = (s: KmsState) => {
      requireOwner(s, label);
      if (!s.tenant || !['vault','runtime','home'].every(role=>s.callers.includes(id+'-'+role))
          || !['current', ...(process.env.AKCS_STATUS_OMITS_PURPOSES === '1' ? ['unknown'] : [])].includes(runtimeGrant(s,k))) throw Error('The vault cannot confirm the three callers and runtime signing purposes');
      // akcs 0.1.0 reports signing purposes for no caller of any tenant, so "current" can never be read back from it.
      // The runtime caller is still bound with --signing-purposes; only the read-back is missing, which ensureKeyVault
      // already tolerates. An operator whose key service is that version says so with AKCS_STATUS_OMITS_PURPOSES=1;
      // without it the read-back is required, as before.
    };
    verify(st);
    const missing = purposes.filter(p=>!st.keys[id+'-'+p]);
    if (missing.length) {
      batch(missing.map(p=>c.createSigningKey(p)));
      st = readStatus(run,k,id);
      verify(st);
    }
    const keys = purposes.map(p=>st.keys[id+'-'+p]);
    if (keys.some(key=>!key) || new Set(keys).size!==3) throw Error('The three distinct vault key IDs could not be confirmed');
    return {relay:keys[0]!, interactions:keys[1]!, homeGate:keys[2]!};
  }, purposes);
}

/** A caller token for one Worker: minted on the CVM, returned to the caller, never printed. */
export function mintToken(run: CvmRun, k: Kms, id: string, subject: string): string {
  const control = controlOf();
  if (control) return controlMint(control, id, subject, k.tokenTtlSecs);
  const out = run(commands(k, id).mint(subject), { secret: true });
  const token = /([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(out)?.[1];
  if (!token) throw new Error(`the key custody did not return a token for ${subject}`);
  return token;
}

/** Runs `az` with these arguments (outside the CVM) and returns its stdout. */
export type AzRun = (args: string[]) => string;

/** Creating a tenant or a signing key unseals through secure key release; binding callers and minting tokens do not. */
export function needsUnseal(st: KmsState, id: string, keys: readonly string[] = ['relay', 'interactions-session']): boolean {
  return !st.tenant || keys.some((k) => !st.keys[`${id}-${k}`]);
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Runs `fn` with the CVM able to reach the attestation service, only when the estate still needs a tenant or a key.
 * The CVM's subnet has no way out by design, so this opens a temporary NAT gateway on it (as the town operator did by
 * hand on 2026-10-15) and ALWAYS removes it again — the CVM is closed before this returns, whether `fn` worked or not.
 */
/** `keys`: the key names (after `<id>-`) `fn` may create — egress opens only if one of them is missing. Creating a
 *  key unseals; a caller that creates a key not in the default pair must name it, or the unseal times out
 *  (fr-estate-7: the home step's `home-gate` key, "secure key release timed out"). */
export function withEgress<T>(az: AzRun, run: CvmRun, k: Kms, id: string, fn: () => T, keys?: readonly string[]): T {
  const e = k.egress;
  if (!e || !needsUnseal(readStatus(run, k, id), id, keys)) return fn();
  const rg = ['-g', k.resourceGroup];
  const pip = 'pip-akcs-skr-build';
  const nat = 'nat-akcs-skr-build';
  try {
    az(['network', 'public-ip', 'create', ...rg, '-n', pip, '-l', e.location, '--sku', 'Standard', '--allocation-method', 'Static', '-o', 'none']);
    az(['network', 'nat', 'gateway', 'create', ...rg, '-n', nat, '-l', e.location, '--public-ip-addresses', pip, '--idle-timeout', '4', '-o', 'none']);
    az(['network', 'vnet', 'subnet', 'update', ...rg, '--vnet-name', e.vnet, '-n', e.subnet, '--nat-gateway', nat, '-o', 'none']);
    // Wait until the CVM can actually reach the attestation service (any HTTP answer will do).
    let reached = false;
    for (let i = 0; i < 6 && !reached; i++) {
      if (i) sleepSync(15_000);
      reached = /EGRESS [1-5]\d\d/.test(run(`curl -s -o /dev/null -m 15 -w "EGRESS %{http_code}\n" ${e.probe} || echo "EGRESS none"`));
    }
    if (!reached) throw new Error(`the key custody could not reach ${e.probe} even with the temporary NAT gateway`);
    return fn();
  } finally {
    const failed: string[] = [];
    const tryAz = (what: string, args: string[]) => { try { az(args); } catch { failed.push(what); } };
    tryAz('detach the NAT gateway', ['network', 'vnet', 'subnet', 'update', ...rg, '--vnet-name', e.vnet, '-n', e.subnet, '--remove', 'natGateway', '-o', 'none']);
    tryAz(`delete ${nat}`, ['network', 'nat', 'gateway', 'delete', ...rg, '-n', nat]);
    tryAz(`delete ${pip}`, ['network', 'public-ip', 'delete', ...rg, '-n', pip]);
    if (failed.length) {
      // Loud on purpose: the key custody must not stay open.
      throw new Error(`the key custody's temporary internet access was NOT fully removed (${failed.join(', ')}) — remove ${nat} and ${pip} from ${k.resourceGroup} by hand`);
    }
  }
}

/** Azure runs ONE run-command on a VM at a time; a second one meanwhile is refused with a Conflict ("Run command extension
 *  execution is in progress"). Another build, or an operator's status check, on the same CVM is normal, so the build waits
 *  and tries again — up to ~5 minutes — rather than stop (fr-estate-9's home step, 2026-12-21). Any other error is thrown at once. */
export const RUN_COMMAND_BUSY = /Run command extension execution is in progress|\(Conflict\)/;
export function retryWhileBusy<A extends unknown[]>(
  fn: (...a: A) => string,
  o: { tries?: number; waitMs?: number; sleep?: (ms: number) => void; log?: (l: string) => void } = {},
): (...a: A) => string {
  const tries = o.tries ?? 20, waitMs = o.waitMs ?? 15_000;
  const sleep = o.sleep ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); });
  return (...a: A) => {
    for (let i = 1; ; i++) {
      try { return fn(...a); } catch (e) {
        const msg = `${(e as Error).message ?? ''}\n${String((e as { stderr?: unknown }).stderr ?? '')}`;
        if (!RUN_COMMAND_BUSY.test(msg) || i >= tries) throw e;
        o.log?.(`  the key vault's VM is busy with another run-command — waiting ${waitMs / 1000}s (try ${i}/${tries})`);
        sleep(waitMs);
      }
    }
  };
}
