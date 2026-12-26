// THE ESTATE'S PRESENTER (Ring 0 spec 467 §4), installed by the operator, one estate at a time:
//
//   key      one P-256 key in the estate's issuer tenant, role `presentation-key:<estate>-home-1`. The key service lets a
//            key of that role sign `ES256_SHA256` and nothing else, and only under evidence.
//   caller   `<estate>-presenter`: that one key, that one signing purpose, evidence required.
//   files    the presenter Worker's settings, the runtime's public settings, and the release signer's row.
//
//   npx tsx scripts/estate-oneclick/presenter.mts <key|files> --estate <id> --custody <file> --out <dir> [--apply]
//
// Without --apply it reads and says what it would do. Each part is made only when absent, and a key or caller that is
// there and is not exactly this plan's stops the run: nothing is ever rebound or widened. No token is printed.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { azArgs, mintToken, operatorCmd, retryWhileBusy, withEgress, type AzRun, type CvmRun, type Kms } from './kms.mts';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function presenterPlan(estate: string) {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(estate)) throw Error('invalid estate id');
  return { tenant: `${estate}-issuer-v1`, key: `${estate}-presentation`, purpose: `presentation-key:${estate}-home-1`, subject: `${estate}-presenter`, signing: 'ES256_SHA256',
    operations: ['key-public-key', 'key-sign'], worker: `${estate}-presenter`, file: `apps/agent-runtime/wrangler.${estate}-presenter.toml` } as const;
}
type Plan = ReturnType<typeof presenterPlan>;
/** The tokens kept in the estate's custody file. Names only. */
export const PRESENTER_CUSTODY = { kms: 'ESTATE_PRESENTER_KMS_TOKEN', release: 'ESTATE_PRESENTER_RELEASE_TOKEN', runtime: 'CREDENTIAL_PRESENTER_TOKEN', rpc: 'PRESENTER_RPC_URL' } as const;

export function presenterCommands(k: Kms, p: Plan) {
  const op = operatorCmd(k), withEnv = (body: string) => `set -a; . ${k.envFile} 2>/dev/null; set +a\n${body}`;
  const select = `import sys,json
d=json.load(sys.stdin); ts=[t for t in d.get("tenants",[]) if t["tenantId"]=="${p.tenant}"]
print("PRESENTER "+json.dumps(dict(tenant=(ts[0]["status"] if ts else None),keys=[k["keyId"] for t in ts for k in t.get("keys",[]) if k["purpose"]=="${p.purpose}"],callers=[dict(subject=c["subject"],status=c["status"],operations=c.get("operations"),purposes=c.get("purposes"),signing=c.get("signingPurposes")) for t in ts for c in t.get("callers",[]) if c["status"]=="ACTIVE" and (c["subject"]=="${p.subject}" or "*" in (c.get("purposes") or []) or "${p.purpose}" in (c.get("purposes") or []))])))`;
  return {
    status: withEnv(`${op} status 2>/dev/null | python3 -c '${select}'`),
    createKey: withEnv(`${op} create-key --tenant-id ${p.tenant} --name ${p.key} --kind SIGNING --algorithm P256 --purpose ${p.purpose} 2>&1 | tail -1`),
    bind: withEnv(`${op} bind-caller --tenant-id ${p.tenant} --issuer ${k.issuer} --subject ${p.subject} --name "${p.subject}" --operations ${p.operations.join(',')} --purposes ${p.purpose} --audiences ${p.purpose} --protection-levels CVM_WRAPPED,CVM_DERIVED --signing-purposes ${p.signing} --require-authority-evidence 2>&1 | tail -2`),
  };
}
export interface PresenterState { tenant: string | null; keys: string[]; callers: { subject: string; status: string; operations?: string[]; purposes?: string[]; signing?: string[] }[] }
export function parsePresenterState(out: string): PresenterState {
  const line = out.split('\n').find((l) => l.startsWith('PRESENTER '));
  if (!line) throw Error('the key service printed no status');
  return JSON.parse(line.slice('PRESENTER '.length)) as PresenterState;
}
/** What is missing. Throws when anything that is there is not exactly the plan's. */
export function presenterWork(st: PresenterState, p: Plan): { keyId?: string; bind: boolean } {
  const same = (a: readonly string[] | undefined, b: readonly string[]) => !!a && [...a].sort().join() === [...b].sort().join();
  if (st.tenant !== 'ACTIVE') throw Error(`the key service has no active tenant ${p.tenant}`);
  if (st.keys.length > 1 || !st.keys.every((x) => UUID.test(x))) throw Error(`more than one key under ${p.purpose}: review it at the key service`);
  for (const c of st.callers)
    if (c.subject !== p.subject || !same(c.purposes, [p.purpose]) || !same(c.signing, [p.signing]) || !c.operations?.every((o) => ['key-public-key', 'key-sign', 'key-read', 'status'].includes(o)))
      throw Error(`the caller ${c.subject} can reach the presentation key and is not exactly this plan's: review it at the key service`);
  if (st.callers.length > 1) throw Error(`more than one active caller ${p.subject}`);
  return { ...(st.keys[0] ? { keyId: st.keys[0] } : {}), bind: st.callers.length === 0 };
}

type Jwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string };
const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');
/** One TOML string: the values are JSON of ids, addresses and digests, none with a quote of its own. */
const literal = (v: unknown) => { const s = JSON.stringify(v); if (s.includes("'")) throw Error('a setting holds a quote'); return `'${s}'`; };
export interface PresenterFacts { keyId: string; publicKeyJwk: Jwk; kmsBaseUrl: string; chainId: number; actor: string; enforcers: Record<string, string>; validator: string; townEpoch: string; townFinality: string; releaseService: string;
  runtimeTokenSha256: string; validFrom: number; expiresAt: number }
export const presenterToml = (p: Plan, f: PresenterFacts) => `# GENERATED by scripts/estate-oneclick/presenter.mts for ${p.worker}. Do not edit: run the step again.
# The estate's presenter: src/evidence/presenter-worker.ts. Private: no route, no workers.dev host.
name = "${p.worker}"
main = "src/evidence/presenter-worker.ts"
compatibility_date = "2026-09-01"
compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]
workers_dev = false
preview_urls = false
routes = []

[vars]
PRESENTER_CONFIG = ${literal({ kms: { baseUrl: f.kmsBaseUrl, tenantId: p.tenant, keyId: f.keyId, publicKeyJwk: f.publicKeyJwk }, chainId: f.chainId, actor: f.actor, enforcers: f.enforcers,
    caller: { tokenHash: f.runtimeTokenSha256, validFrom: f.validFrom, expiresAt: f.expiresAt } })}
UNIVERSAL_SIGNATURE_VALIDATOR = "${f.validator}"
TOWN_EPOCH = "${f.townEpoch}"

[[services]]
binding = "TOWN_FINALITY"
service = "${f.townFinality}"

[[vpc_services]]
binding = "RELEASE_SIGNER"
service_id = "${f.releaseService}"

[[durable_objects.bindings]]
name = "PRESENTER_LEDGER"
class_name = "PresenterLedger"
[[migrations]]
tag = "v1"
new_sqlite_classes = ["PresenterLedger"]
`;
/** The release signer's file with this estate's presenter in it. Every other line is kept as it is. */
export function withPresenter<T extends { presenters?: { estate: string }[] }>(release: T, row: { estate: string; tokenHash: string; validFrom: number; expiresAt: number }): T {
  return { ...release, presenters: [...(release.presenters ?? []).filter((x) => x.estate !== row.estate), row].sort((a, b) => a.estate.localeCompare(b.estate)) };
}

async function main() {
  const argv = process.argv.slice(2), [step] = argv, arg = (n: string) => { const i = argv.indexOf('--' + n); return i < 0 ? undefined : argv[i + 1]; };
  const estate = arg('estate') ?? '', custodyFile = arg('custody') ?? '', out = arg('out') ?? '', APPLY = argv.includes('--apply');
  if (!['key', 'files'].includes(step ?? '') || !existsSync(custodyFile) || !existsSync(out)) throw Error('usage: presenter.mts <key|files> --estate <id> --custody <file> --out <dir> [--apply]');
  const p = presenterPlan(estate), kms = (JSON.parse(readFileSync(new URL('./towns/faithchain.json', import.meta.url), 'utf8')) as { kms: Kms }).kms;
  const az: AzRun = (args) => execFileSync('az', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 24 });
  const cvm: CvmRun = retryWhileBusy((script: string) => az(azArgs(kms, script)));
  const custody = () => Object.fromEntries(readFileSync(custodyFile, 'utf8').split('\n').flatMap((l) => { const m = /^([A-Z0-9_]+)=(.*)$/.exec(l); return m ? [[m[1]!, m[2]!]] : []; })) as Record<string, string>;
  const keep = (name: string, value: string, what: string) => { if (!custody()[name]) writeFileSync(custodyFile, `${readFileSync(custodyFile, 'utf8').replace(/\n?$/, '\n')}# ${what}\n${name}=${value}\n`, { mode: 0o600 }); };
  const say = (s: string) => console.log((APPLY ? '' : 'WOULD ') + s);

  if (step === 'key') {
    const c = presenterCommands(kms, p), read = () => presenterWork(parsePresenterState(cvm(c.status)), p);
    let work = read();
    console.log(`key service: tenant ${p.tenant} active; key ${work.keyId ?? 'absent'}; caller ${work.bind ? 'absent' : 'present'}`);
    if (!work.keyId) {
      say(`create ${p.key} (P-256, ${p.purpose}), with the way out to the attestation service open only while it is made`);
      if (APPLY) { withEgress(az, cvm, kms, estate, () => cvm(c.createKey), ['presentation']); work = read(); if (!work.keyId) throw Error('the key service did not make the key'); }
    }
    if (work.bind) {
      say(`bind ${p.subject}: ${p.operations.join(' and ')} on ${p.purpose}, ${p.signing} only, evidence required`);
      if (APPLY) { cvm(c.bind); work = read(); if (work.bind) throw Error('the key service did not bind the caller'); }
    }
    if (!custody()[PRESENTER_CUSTODY.kms]) { say(`mint that caller's token into the custody file`); if (APPLY) keep(PRESENTER_CUSTODY.kms, mintToken(cvm, kms, estate, p.subject), `the presenter Worker's caller at the key service: ${p.signing} on ${p.purpose}`); }
    if (APPLY) { writeFileSync(join(out, 'key.json'), JSON.stringify({ keyId: work.keyId, purpose: p.purpose, tenant: p.tenant }, null, 1) + '\n'); console.log(`key ${work.keyId}`); }
    return;
  }

  const { keyId } = JSON.parse(readFileSync(join(out, 'key.json'), 'utf8')) as { keyId: string };
  const facts = JSON.parse(readFileSync(join(out, 'facts.json'), 'utf8')) as Pick<PresenterFacts, 'kmsBaseUrl' | 'chainId' | 'actor' | 'enforcers' | 'validator' | 'townEpoch' | 'townFinality' | 'releaseService'>;
  const token = custody()[PRESENTER_CUSTODY.kms];
  if (!token) throw Error('run the key step first');
  // Read through the caller itself: that it can, and that the key is what the settings will say.
  const r = await fetch(`${facts.kmsBaseUrl}/v1/keys/${keyId}/public-key`, { headers: { authorization: 'Bearer ' + token, 'x-akcs-tenant-id': p.tenant, 'x-akcs-request-id': randomUUID() }, signal: AbortSignal.timeout(10_000) });
  const j = (await r.json() as { publicKeyJwk?: Jwk }).publicKeyJwk;
  if (r.status !== 200 || !j?.x || !j.y || j.crv !== 'P-256') throw Error(`the key service did not show the public key (${r.status})`);
  if (APPLY) for (const n of ['release', 'runtime'] as const) keep(PRESENTER_CUSTODY[n], randomBytes(32).toString('base64url'), n === 'release' ? 'the presenter Worker\'s token for the release signer' : 'the runtime\'s token for the presenter Worker');
  const kept = custody(), digest = (n: 'release' | 'runtime') => { const v = kept[PRESENTER_CUSTODY[n]]; if (!v && APPLY) throw Error('no token'); return sha256Hex(v ?? 'dry-' + n); };
  const now = Math.floor(Date.now() / 1000), window = { validFrom: now - 300, expiresAt: now + 90 * 86_400 }, publicKeyJwk: Jwk = { kty: 'EC', crv: 'P-256', x: j.x, y: j.y };
  const toml = presenterToml(p, { ...facts, keyId, publicKeyJwk, runtimeTokenSha256: digest('runtime'), ...window });
  const release = withPresenter(JSON.parse(readFileSync(join(out, 'release.base.json'), 'utf8')), { estate, tokenHash: digest('release'), ...window });
  const runtime = `CREDENTIAL_PRESENTATION = ${literal({ actor: facts.actor, publicKeyJwk })}\n`;
  say(`write ${p.file}, release.json and runtime.toml.txt (public key ${j.x.slice(0, 8)}…)`);
  if (APPLY) { writeFileSync(p.file, toml); writeFileSync(join(out, 'release.json'), JSON.stringify(release, null, 2) + '\n'); writeFileSync(join(out, 'runtime.toml.txt'), runtime); }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main().catch((e: Error) => { console.error(e.message.split('\n')[0]); process.exit(1); });
