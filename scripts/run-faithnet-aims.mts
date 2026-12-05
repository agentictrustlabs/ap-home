// Run from this checkout: pnpm exec tsx scripts/run-faithnet-aims.mts <new-output-directory> <ap-town-checkout>
import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { basename, join, resolve, relative } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { gateOutputDigest, signGateReport, webCryptoJwsSigner, type GateReportV1, type AimsRequirementId } from '@agenticprimitives/registry-kit/conformance';
import { gatherAimsInputs, generateEstateStatement, rpcChainReader } from './aims-statement.mts';
import { estateForRuntime, runtimeOf } from './lib/estate-hosts.mts';
import { gateResult, outputFile, readRunnerKey, sameSubject, verifyScopedOutput } from './lib/faithnet-gate-reports.mts';

const root = fileURLToPath(new URL('../', import.meta.url));
const [directory, checkout] = process.argv.slice(2);
if (!directory || !checkout) throw new Error('expected a new output directory and the ap-town checkout');
const out = resolve(directory);
const town = resolve(checkout);
const townRevision = '26a7415ad83b297a4e612f358b289be516ffd4ae';
const revision = (cwd: string) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
if (revision(town) !== townRevision || execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: town }).length)
  throw new Error('ap-town checkout must be clean and at ' + townRevision);
if (execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root }).length)
  throw new Error('ap-home checkout must be clean before attesting gate results');
const key = readRunnerKey(root);
const keyFile = join(homedir(), '.local/state/faithnet-aims/gate-reports.pem');
const metadata = statSync(keyFile);
if (!metadata.isFile() || (metadata.mode & 0o077) || metadata.uid !== process.getuid!()) throw new Error('gate key must be owner-only');
const privateKey = createPrivateKey(readFileSync(keyFile));
if (createPublicKey(privateKey).export({ format: 'jwk' }).x !== key.jwk.x) throw new Error('operator key differs from registered key');
const signer = webCryptoJwsSigner(key.id, await crypto.subtle.importKey('pkcs8', privateKey.export({ type: 'pkcs8', format: 'der' }), 'Ed25519', false, ['sign']));
const declarationFile = 'estates/faithnet.estate.json';
const estate = JSON.parse(readFileSync(join(root, declarationFile), 'utf8'));
const runtime = runtimeOf(estate);
const { d } = estateForRuntime(root, runtime);
const home = 'https://' + d.homeHost;
const rpc = runtime + '/rpc';
const chain = rpcChainReader(rpc);
const { subject } = await gatherAimsInputs({ root, declarationFile, chain, now: new Date().toISOString() });
const releaseFile = join(town, 'apps/town-agent/released/faithchain-card.json');
const release = JSON.parse(readFileSync(releaseFile, 'utf8'));
const townSubject = { ...subject, estate: release.smartAgentBinding.binding.canonicalAgentId, chainId: release.smartAgentBinding.chainId };
const requirements = JSON.parse(readFileSync(join(root, 'scripts/aims-requirements.json'), 'utf8')).requirements;
const ledger = JSON.parse(readFileSync(join(root, 'scripts/live-gates.json'), 'utf8'));
const health = await fetch(runtime + '/health');
if (!health.ok || Number((await health.json()).chainId) !== subject.chainId) throw new Error('runtime health disagrees with declared chain');
mkdirSync(out, { mode: 0o700 });
let failed = false;
for (const [name, target] of [['estate', subject], ['town', townSubject]] as const) {
  const scope = key.scopes.find(s => sameSubject(s.subject, target));
  if (!scope) throw new Error('no gate authority for ' + name);
  const reports = [];
  for (const id of scope.gates) {
    const isTown = name === 'town';
    const script = isTown ? 'scripts/gate-card-signature.mts' : ledger.gates.find((g: {id: string}) => g.id === id)?.script;
    if (!script || (isTown && id !== 'gate:card-signature')) throw new Error('unknown gate ' + id);
    const cwd = isTown ? join(town, 'apps/town-agent') : root;
    const args = [script, ...(isTown ? ['--origin', release.origin, '--release', releaseFile] : [])];
    const startedAt = new Date().toISOString();
    const run = spawnSync(join(cwd, 'node_modules/.bin/tsx'), args, { cwd, timeout: 300_000, maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME_URL: home, A2A_URL: runtime, HOME_MCP_URL: d.hosts?.homeMcp ?? `https://home-mcp.${d.zone}`, RPC_URL: rpc } });
    const output = Buffer.concat([run.stdout ?? Buffer.alloc(0), run.stderr ?? Buffer.alloc(0)]);
    const marker = isTown ? 'CARD SIGNATURE GATE GREEN' : id === 'verify-intent-trace' ? '✓ spec 414 A1:' : '✓ ' + id;
    const report: GateReportV1 = { gateId: id, runId: revision(isTown ? town : root) + '/' + randomUUID(), subject: target,
      startedAt, finishedAt: new Date().toISOString(), ...gateResult(run.error ? null : run.status, output.toString(), marker),
      requirements: isTown ? [] : Object.keys(requirements).filter(r => requirements[r].gate === id) as AimsRequirementId[],
      outputDigest: gateOutputDigest(output) };
    writeFileSync(join(out, outputFile(report)), output, { mode: 0o600 });
    const jws = await signGateReport(report, signer);
    await verifyScopedOutput(jws, key, target, out);
    reports.push({ signer: key.id, jws });
    console.log(name, id, report.result, report.outputDigest);
    if (report.result !== 'green') failed = true;
  }
  writeFileSync(join(out, name + '.json'), JSON.stringify({reports}, null, 2) + '\n');
}
const statement = await generateEstateStatement({ root, declarationFile, chain, now: new Date().toISOString(), gatesReport: relative(root, join(out, 'estate.json')) });
writeFileSync(join(out, 'statement.json'), JSON.stringify(statement, null, 2) + '\n');
console.log(basename(out), 'demonstrated:', statement.rows.filter(r => r.assurance === 'demonstrated').map(r => r.id).join(', '), 'claimable:', statement.claimable);
if (failed) process.exitCode = 1;
