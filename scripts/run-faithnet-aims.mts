// Run from this checkout: pnpm exec tsx scripts/run-faithnet-aims.mts <new-output-directory> <ap-town-checkout> [ap-federation-checkout] [previous-signed-directory]
import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, relative } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { AIMS_FACT_MAX_AGE_MS, gateOutputDigest, signGateReport, webCryptoJwsSigner, type GateReportV1, type AimsRequirementId } from '@agenticprimitives/registry-kit/conformance';
import { gatherAimsInputs, generateEstateStatement, requirementsFor, rpcChainReader } from './aims-statement.mts';
import { isRemainingGate, remainingVerdict } from './lib/faithnet-remaining-gates.mts';
import { measureRemaining } from './lib/faithnet-closure-observations.mts';
import { estateForRuntime, runtimeOf } from './lib/estate-hosts.mts';
import { federationSignatureGate as federationGate, gateResult, outputFile, withdrawalEvidence, readRunnerKey, sameSubject, strictProfileReport, verifyScopedOutput } from './lib/faithnet-gate-reports.mts';

const root = fileURLToPath(new URL('../', import.meta.url));
const [directory, checkout, federationCheckout, previous, option] = process.argv.slice(2);
const update = option === '--update-boundaries';
const remainingOnly = option === '--remaining';
if (option && !update && !remainingOnly) throw new Error('unknown assessment option');
if ((update || remainingOnly) && !previous) throw new Error('a boundary update requires an earlier signed bundle');
if (!directory || !checkout) throw new Error('expected a new output directory and ap-town checkout');
const federation = resolve(federationCheckout ?? process.env.AP_FEDERATION_CHECKOUT ?? join(dirname(resolve(checkout)), 'ap-federation'));
const out = resolve(directory);
const town = resolve(checkout);
const townRevision = '26a7415ad83b297a4e612f358b289be516ffd4ae';
const revision = (cwd: string) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
if (revision(town) !== townRevision || execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: town }).length)
  throw new Error('ap-town checkout must be clean and at ' + townRevision);
if (execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root }).length)
  throw new Error('ap-home checkout must be clean before attesting gate results');
if (revision(federation) !== federationGate.revision || execFileSync('git', ['status', '--porcelain'], { cwd: federation }).length)
  throw new Error('expected a clean ap-federation checkout at ' + federationGate.revision);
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
const requirements = requirementsFor(root, subject);
const ledger = JSON.parse(readFileSync(join(root, 'scripts/live-gates.json'), 'utf8'));
const health = await fetch(runtime + '/health');
if (!health.ok || Number((await health.json()).chainId) !== subject.chainId) throw new Error('runtime health disagrees with declared chain');
mkdirSync(out, { mode: 0o700 });
let failed = false;
for (const [name, target] of [['estate', subject], ['town', townSubject]] as const) {
  const scope = key.scopes.find(s => sameSubject(s.subject, target));
  if (!scope) throw new Error('no gate authority for ' + name);
  const reports = [];
  const previousEntries: {signer: string; jws: string}[] = remainingOnly
    ? JSON.parse(readFileSync(join(previous!, name + '.json'), 'utf8')).reports : [];
  const retained = await Promise.all(previousEntries.map(async entry => {
    if (entry.signer !== key.id) throw new Error('previous report has an unexpected signer');
    return { entry, report: await verifyScopedOutput(entry.jws, key, target, previous!) };
  }));
  for (const id of scope.gates) {
    if (isRemainingGate(id)) {
      const startedAt = new Date().toISOString();
      let transport = { passed: false, detail: 'A release-matched signed federation transport report is required.' };
      if (id === 'verify-faithnet-adapter-security') {
        for (const entry of reports) {
          const prior = await verifyScopedOutput(entry.jws, key, target, out);
          if (prior.gateId === federationGate.id) transport = { passed: strictProfileReport(prior, out), detail: prior.outputDigest };
        }
      }
      const evidence = measureRemaining(id, root, town, federation, transport);
      const bytes = Buffer.from(JSON.stringify(evidence, null, 2) + '\n');
      const report: GateReportV1 = { subject: target, gateId: id, requirements: Object.keys(requirements).filter(r => requirements[r].gate === id) as AimsRequirementId[],
        runId: revision(root) + '/' + randomUUID(), startedAt, finishedAt: new Date().toISOString(),
        ...remainingVerdict(id, evidence.observations), outputDigest: gateOutputDigest(bytes) };
      writeFileSync(join(out, outputFile(report)), bytes, { mode: 0o600 });
      const jws = await signGateReport(report, signer);
      await verifyScopedOutput(jws, key, target, out);
      reports.push({ signer: key.id, jws });
      if (report.result !== 'green') failed = true;
      console.log(name, id, report.result, report.checks, outputFile(report));
      continue;
    }
    if (remainingOnly) {
      const matches = retained.filter(({ report }) => report.gateId === id);
      if (matches.length !== 1) throw new Error('expected one prior report for ' + id);
      const { entry, report } = matches[0]!;
      const age = Date.now() - Date.parse(report.finishedAt);
      if (!(age >= 0 && age <= AIMS_FACT_MAX_AGE_MS.gate)) throw new Error('previous observation needs a new measurement: ' + id);
      // A passed strict transport result has a serving-version check further below.
      if (id !== federationGate.id || report.result !== 'green') {
        copyFileSync(join(previous!, outputFile(report)), join(out, outputFile(report)));
        reports.push(entry);
        if (report.result !== 'green') failed = true;
        continue;
      }
    }
    if (id === 'verify-faithnet-revocation-and-risk') {
      const now = new Date().toISOString();
      let passed = true;
      const evidence = await withdrawalEvidence(reports, key, target, out).catch(error => {
        passed = false;
        failed = true;
        return { startedAt: now, finishedAt: now, output: String(error) + '\n' };
      });
      const output = Buffer.from(evidence.output);
      const report: GateReportV1 = { gateId: id, runId: revision(root) + '/' + randomUUID(), subject: target,
        startedAt: evidence.startedAt, finishedAt: evidence.finishedAt, result: passed ? 'green' : 'red', requirements: ['M13'],
        checks: { total: 1, passed: Number(passed), skipped: 0, failed: Number(!passed) }, outputDigest: gateOutputDigest(output) };
      writeFileSync(join(out, outputFile(report)), output, { mode: 0o600 });
      const jws = await signGateReport(report, signer);
      await verifyScopedOutput(jws, key, target, out);
      reports.push({ signer: key.id, jws });
      console.log(name, id, report.result, report.outputDigest);
      continue;
    }
    const isTown = name === 'town';
    const isFederation = id === federationGate.id;
    const localDiagnostic = ['verify-faithnet-workload-enrollment', 'verify-faithnet-authority-paths', 'verify-faithnet-adapter-census', 'verify-faithnet-workspace-archive', 'verify-faithnet-native-expiry',
      'verify-faithnet-resource-subject', 'verify-faithnet-native-revocation', 'verify-faithnet-bound-approval'].includes(id);
    const script = localDiagnostic ? `scripts/${id}.mts` : isFederation ? 'scripts/gate-door-signature.mts' : isTown ? 'scripts/gate-card-signature.mts' : ledger.gates.find((g: {id: string}) => g.id === id)?.script;
    if (!script || (isTown && id !== 'gate:card-signature')) throw new Error('unknown gate ' + id);
    const cwd = isFederation ? federation : isTown ? join(town, 'apps/town-agent') : root;
    const args = [script, ...(isTown ? ['--origin', release.origin, '--release', releaseFile] : [])];
    // A targeted reassessment retains prior signed observations and their dates for the untouched controls.
    const refresh = new Set(['verify-faithnet-authority-paths', 'verify-faithnet-resource-subject', 'verify-faithnet-workload-enrollment',
      'verify-faithnet-native-expiry', 'verify-faithnet-native-revocation', 'verify-faithnet-adapter-census', 'verify-aims-audit-store',
      'verify-aims-audit-posture', 'gate:card-signature']);
    if (update && !refresh.has(id) && !isFederation) {
      const bundle = JSON.parse(readFileSync(join(previous, name + '.json'), 'utf8'));
      const verified = await Promise.all(bundle.reports.map(async (entry: {signer: string; jws: string}) =>
        ({ entry, report: await verifyScopedOutput(entry.jws, key, target, previous) })));
      const matches = verified.filter(v => v.report.gateId === id);
      if (matches.length !== 1) throw new Error('missing original report for ' + id);
      const { entry, report } = matches[0];
      const age = Date.now() - Date.parse(report.finishedAt);
      if (entry.signer !== key.id || age < 0 || age > AIMS_FACT_MAX_AGE_MS.gate || report.result !== 'green')
        throw new Error('original observation is stale or unsuccessful: ' + id);
      copyFileSync(join(previous, outputFile(report)), join(out, outputFile(report)));
      await verifyScopedOutput(entry.jws, key, target, out);
      reports.push(entry);
      console.log(name, id, 'retained', report.finishedAt);
      continue;
    }
    let omitted: string | undefined;
    let boundary = '';
    if (isFederation) {
      const res = await fetch(federationGate.origin + '/health', { redirect: 'error' });
      if (!res.ok) throw new Error('unhealthy federation door');
      const door = await res.json();
      if (door.boundaryId !== federationGate.boundary || door.receivingEstate !== estate.id || Number(door.chainId) !== subject.chainId)
        throw new Error('federation door does not identify the target estate and chain');
      boundary = `boundary ${door.boundaryId} ${subject.chainId} ${federationGate.origin}\n`;
      if (previous) {
        // The deployment must have served all traffic continuously since before the signed observation.
        const doorDir = join(federation, 'apps/door');
        const deployments = JSON.parse(execFileSync(join(doorDir, 'node_modules/.bin/wrangler'),
          ['deployments', 'list', '--env', 'faithnet', '--json'], { cwd: doorDir, encoding: 'utf8' })) as {
          created_on: string; versions: { version_id: string; percentage: number }[];
        }[];
        const latest = deployments.sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0];
        const version = latest?.versions[0];
        if (!latest || !version || latest.versions.length !== 1 || version.percentage !== 100)
          throw new Error('cannot carry federation evidence across a split deployment');
        const since = Date.parse(latest.created_on);
        const prior = JSON.parse(readFileSync(join(previous, 'estate.json'), 'utf8')) as { reports: { signer: string; jws: string }[] };
        const verified = await Promise.all(prior.reports.map(async entry => ({ entry,
          report: await verifyScopedOutput(entry.jws, key, target, previous) })));
        const matches = verified.filter(({ report }) => report.gateId === id);
        if (matches.length !== 1) throw new Error('expected one signed federation report');
        const { entry, report } = matches[0]!;
        const start = Date.parse(report.startedAt), end = Date.parse(report.finishedAt), age = Date.now() - end;
        if (entry.signer !== key.id || !(since <= start && start <= end && age >= 0 && age <= AIMS_FACT_MAX_AGE_MS.gate) ||
            !strictProfileReport(report, previous)) {
          if (!update && !remainingOnly) throw new Error('federation evidence is stale or predates the current deployment');
          omitted = 'Prior full strict-signature observation does not cover the current Worker ' + version.version_id;
        } else {
        copyFileSync(join(previous, outputFile(report)), join(out, outputFile(report)));
        await verifyScopedOutput(entry.jws, key, target, out);
        reports.push(entry);
        console.log(name, id, report.result, report.outputDigest, 'original observation', report.finishedAt, 'Worker', version.version_id);
        continue;
        }
      }
    }
    const holderAt: string | undefined = id === 'verify-faithnet-workload-enrollment'
      ? JSON.parse(readFileSync(join(root, 'docs/aims/faithnet-workload-holder/observation.json'), 'utf8')).observedAt : undefined;
    if (holderAt) {
      const age = Date.now() - Date.parse(holderAt);
      if (!(age >= 0 && age <= AIMS_FACT_MAX_AGE_MS.gate)) throw new Error('A fresh holder presentation is required');
      const dir = join(federation, 'apps/door');
      const rows = JSON.parse(execFileSync(join(dir,'node_modules/.bin/wrangler'), ['deployments','list','--env','faithnet','--json'], {cwd: dir, encoding:'utf8'}));
      const latest = rows.sort((a: {created_on:string}, b: {created_on:string}) => Date.parse(b.created_on)-Date.parse(a.created_on))[0];
      if (latest.versions.length !== 1 || latest.versions[0].percentage !== 100 || latest.versions[0].version_id !== '139b09f7-e35d-4944-84ff-96fd6885dca2' ||
          Date.parse(latest.created_on) > Date.parse(holderAt)) throw new Error('The holder observation must cover the serving Worker');
    }
    const startedAt = holderAt ?? new Date().toISOString();
    const run = omitted ? { stdout: Buffer.from('⊘ skipped: ' + omitted + '\n'), stderr: Buffer.alloc(0), status: 0, error: undefined } : spawnSync(join(cwd, 'node_modules/.bin/tsx'), args, { cwd, timeout: id === 'verify-faithnet-workspace-archive' ? 600_000 : 300_000, maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH, FEDERATION_DOOR_URL: federationGate.origin, HOME_URL: home, A2A_URL: runtime, HOME_MCP_URL: d.hosts?.homeMcp ?? `https://home-mcp.${d.zone}`, RPC_URL: rpc } });
    const output = Buffer.concat([Buffer.from(boundary), run.stdout ?? Buffer.alloc(0), run.stderr ?? Buffer.alloc(0)]);
    const marker = isFederation ? federationGate.marker : isTown ? 'CARD SIGNATURE GATE GREEN' : id === 'verify-intent-trace' ? '✓ spec 414 A1:' : '✓ ' + id;
    const report: GateReportV1 = { gateId: id, runId: revision(cwd) + '/' + randomUUID(), subject: target,
      startedAt, finishedAt: holderAt ?? new Date().toISOString(), ...gateResult(run.error ? null : run.status, output.toString(), marker),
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
