// Read the released Worker identities, then exercise the existing consumer and publication checks.
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { adapterGate, expiryGate, type Observation } from './faithnet-remaining-gates.mts';

function run(cwd: string, program: string, args: string[], timeout = 240_000) {
  const result = spawnSync(program, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 });
  // Child stderr can contain provider responses. Retain only the measured evidence.
  return { ok: result.status === 0 && !result.error, stdout: result.stdout ?? '', status: result.status };
}
function output(cwd: string, program: string, args: string[]) {
  const r = run(cwd, program, args);
  if (!r.ok) throw new Error(program.split('/').at(-1) + ' did not complete');
  return r.stdout.trim();
}
function git(cwd: string, ...args: string[]) { return output(cwd, 'git', args); }
function serving(root: string, app: string) {
  const cwd = join(root, 'apps', app);
  const wrangler = join(root, 'node_modules/.bin/wrangler');
  const query = (args: string[]) => JSON.parse(output(cwd, wrangler, [...args, '--env', 'faithnet', '--json']));
  const list = query(['deployments', 'list']) as { created_on: string; versions: { version_id: string; percentage: number }[] }[];
  const deployment = list.sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0];
  const v = deployment?.versions[0];
  if (!v || deployment.versions.length !== 1 || v.percentage !== 100) throw new Error(app + ' has no single serving version');
  const info = query(['versions', 'view', v.version_id]);
  const source = /\bsource ([a-f0-9]{40})\b/.exec(info.annotations?.['workers/message'] ?? '')?.[1];
  if (!source || info.id !== v.version_id) throw new Error(app + ' lacks a release source annotation');
  return { app, version: v.version_id, source, deployedAt: deployment.created_on };
}
const rows = (stdout: string) => stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
const ok = (passed: boolean, detail: unknown) => ({ passed, detail });

// Only passing cases in the reviewed checkout count as consumer evidence.
function handlerClasses(checkout: string) {
  const tests = [
    { app: 'agent-runtime', file: 'test/grant-store-real-builder.test.ts', pattern: 'expires and renews at the grant consumer',
      classes: ['interactions-grant', 'inbox-delivery-grant'] },
    { app: 'home', file: 'server/_lib/app-bearer-routes.test.ts', pattern: 'expires and renews at the protected Home resource',
      classes: ['home-session', 'relying-app-id-token'] },
    { app: 'home-mcp', file: 'test/credential-expiry.test.ts', pattern: 'accepts before expiry, refuses at expiry and accepts a new grant',
      classes: ['home-mcp-access', 'home-mcp-refresh', 'home-mcp-connection-key'] },
  ];
  const covered: string[] = [];
  for (const test of tests) {
    const cwd = join(checkout, 'apps', test.app);
    const result = run(cwd, 'pnpm', ['exec', 'vitest', 'run', test.file, '-t', test.pattern, '--reporter=json']);
    if (!result.ok) continue;
    const cases = JSON.parse(result.stdout).testResults.flatMap((t: { assertionResults: unknown[] }) => t.assertionResults);
    for (const id of test.classes) if (cases.some((c: { title: string; status: string }) =>
      c.status === 'passed' && [id, "'" + id + "'"].some(label => c.title === label + ' ' + test.pattern))) covered.push(id);
  }
  return covered;
}

export function measureRemaining(gate: string, root: string, town: string, federation: string, transport: { passed: boolean; detail: unknown }) {
  if (gate !== expiryGate && gate !== adapterGate) throw new Error('unknown Faithnet gate');
  const tsx = join(root, 'node_modules/.bin/tsx');
  const script = (name: string, args: string[] = []) => run(root, tsx, ['scripts/' + name + '.mts', ...args]);
  const observations: Observation[] = [];
  function check(name: string, probe: () => ReturnType<typeof ok>) {
    try { observations.push({ name, ...probe() }); }
    catch (e) { observations.push({ name, passed: false, detail: e instanceof SyntaxError ? 'invalid probe output' : String(e instanceof Error ? e.message : 'probe failed').slice(0, 180) }); }
  }
  const checkout = resolve(process.env.FAITHNET_RUNTIME_CHECKOUT ?? root);
  const core = process.env.FAITHNET_STANDARDS_CHECKOUT;
  const release = () => [serving(root, 'agent-runtime'), serving(root, 'home-mcp')];
  let start: ReturnType<typeof release> = [];
  check('serving-release', () => {
    start = release();
    return ok(true, start);
  });
  function runtimeSource() {
    if (!start[0]) throw new Error('missing serving revision');
    return start[0].source;
  }
  const testRevision = '00672afd57b666a36df28363a022e18f79ac96f3';
  const currentTests = () => {
    if (git(checkout, 'rev-parse', 'HEAD') !== testRevision) throw new Error('expected the reviewed consumer tests at ' + testRevision);
    for (const [worker, paths] of [[start[0], ['apps/agent-runtime/src', 'apps/shared', 'apps/home/server', 'apps/home/src']],
        [start[1], ['apps/home-mcp/src', 'apps/shared']]] as const) {
      if (!worker || !run(checkout, 'git', ['diff', '--quiet', worker.source, '--', ...paths, 'pnpm-lock.yaml',
        ':(exclude)**/*.test.ts', ':(exclude)**/*.test.mts']).ok) throw new Error('test checkout differs from serving application source');
    }
    if (git(checkout, 'status', '--porcelain')) throw new Error('test checkout has uncommitted changes');
  };
  if (gate === expiryGate) {
    let classes: string[] = [];
    const covered = new Set<string>();
    check('credential-inventory', () => {
      const r = script('check-faithnet-credential-lifetimes', [checkout, '--release', runtimeSource()]);
      if (!r.ok) return ok(false, 'released inventory or demo session check failed');
      const inv = JSON.parse(r.stdout);
      classes = inv.classes.map((c: { id: string }) => c.id);
      return ok(inv.classCount === classes.length && new Set(classes).size === classes.length && classes.length > 0 &&
        inv.runtimeSource === runtimeSource(), { classes, homeSessions: inv.homeSessions, aboveRecommendation: inv.exceedsRecommendedDuration });
    });
    check('native-resources', () => {
      const r = script('verify-faithnet-native-expiry');
      if (!r.ok) return ok(false, 'native expiry and renewal probe failed');
      const receipts = rows(r.stdout).filter(v => v.credentialClass);
      for (const [id, uri] of [['ask-as-me-wire', 'https://a2a.faithnet.io/harness/records'],
          ['vault-record-scope-grant', 'https://edge.faithnet.io/mcp/vault/get']]) {
        if (receipts.some(v => v.resource === uri && v.credentialClass === id && v.originalRead === 200 &&
          v.expiredRead === 401 && v.renewedRead === 200 && v.originalAfterRenewal === 401)) covered.add(id);
      }
      return ok(covered.size === 2, receipts);
    });
    check('outbound-connector', () => {
      const names: { name: string }[] = JSON.parse(output(join(root, 'apps/agent-runtime'), join(root, 'node_modules/.bin/wrangler'), ['secret', 'list', '--env', 'faithnet']));
      if (!names.some(s => s.name === 'AKCS_MCP_ENVELOPE_TOKEN')) return ok(false, 'Faithnet runtime lacks AKCS_MCP_ENVELOPE_TOKEN');
      const r = script('verify-faithnet-resource-subject', ['--check-connector-consent']);
      const receipt = rows(r.stdout).find(v => v.outboundConnector === 'Faithnet demo');
      const passed = r.ok && receipt?.beforeExpiry === 'called' && receipt.afterExpiry === 'credential required' &&
        receipt.afterRenewal === 'called' && receipt.sameProviderCredentialAfterConsentExpired === 'accepted at provider' && receipt.fixtureRemoved === true;
      if (passed) covered.add('mcp-connector-bearer');
      return ok(Boolean(passed), receipt ?? 'live connector expiry and reattachment did not complete');
    });
    check('consumer-coverage', () => {
      currentTests();
      const local = handlerClasses(checkout);
      local.forEach(id => covered.add(id));
      const missing = classes.filter(id => !covered.has(id));
      return ok(classes.length > 0 && !missing.length, { testRevision, liveAndLocalClasses: [...covered].sort(), localHandlerClasses: local, missing });
    });
  } else {
    check('published-and-approved', () => {
      const r = script('check-faithnet-published-adapters', ['docs/aims/faithnet-boundaries-2026-12-05/candidate-review.json', '--release', runtimeSource()]);
      const v = JSON.parse(r.stdout);
      return ok(r.ok && v.runtimeSource === runtimeSource() && v.adapterDeclarationsComplete === true && v.published.length === 6 &&
        v.published.every((p: { matchesExpected: boolean; approvedMatchesExpected: boolean }) => p.matchesExpected && p.approvedMatchesExpected),
        { release: v.runtimeSource, definitions: v.published });
    });
    check('released-standards', () => {
      if (!core) throw new Error('set FAITHNET_STANDARDS_CHECKOUT to the reviewed Ring 0 checkout');
      const r = script('check-faithnet-security-lock', [core, '--require-released']);
      const v = JSON.parse(r.stdout);
      const declared = JSON.parse(git(checkout, 'show', runtimeSource() + ':package.json'));
      const pin = declared.dependencies?.['@agenticprimitives/registry-kit'] ?? declared.devDependencies?.['@agenticprimitives/registry-kit'];
      const reviewed = JSON.parse(readFileSync(join(root, 'docs/aims/faithnet-remaining-2026-12-05/observations.json'), 'utf8')).m17.standards;
      const pinsMatch = v.targets.length === reviewed.targets.length && reviewed.targets.every((p: {id:string;candidate: {sourceUri:string;sourceDigest:string;securityReferences:string[]}}) => {
        const actual = v.targets.find((t: {id:string}) => t.id === p.id)?.candidate;
        return actual?.sourceUri === p.candidate.sourceUri && actual.sourceDigest === p.candidate.sourceDigest &&
          JSON.stringify([...actual.securityReferences].sort()) === JSON.stringify([...p.candidate.securityReferences].sort());
      });
      return ok(r.ok && pinsMatch && pin === v.registryKitVersion && v.releasedMatchesReviewed === 13 &&
        v.candidateComplete === 13, { installed: v.registryKitVersion, releasePin: pin, matched: v.releasedMatchesReviewed, reviewed: v.candidateComplete, sources: v.observations });
    });
    check('town-a2a', () => {
      const r = run(root, 'uv', ['run', '--script', 'scripts/verify-faithnet-town-peer.py', join(town, 'apps/town-agent/released/faithchain-card.json')]);
      const v = JSON.parse(r.stdout);
      return ok(r.ok && v.estate === 'faithnet' && v.skill === 'town.estate' && v.endpoint === 'https://town.faithnet.io/a2a', v);
    });
    check('estate-mcp', () => {
      const r = script('verify-faithnet-resource-subject', ['--check-mcp-peer']);
      const v = rows(r.stdout).find(s => s.peer === '@modelcontextprotocol/sdk');
      return ok(r.ok && v?.observations.length === 2 && new Set(v.observations.map((s: { matchedSubject: string }) => s.matchedSubject)).size === 2 &&
        v.observations.every((s: {resource: string}) => s.resource === 'https://home-mcp.faithnet.io/mcp'), v ?? 'protected peer checks did not complete');
    });
    check('native-transport-security', () => transport);
    check('protocol-security', () => {
      // Each reviewed probe checks its release's configuration and its applicable peer controls.
      // A disabled family needs an observation of that release's disabled boundary.
      const profiles = ['wimse-credential', 'authzen-pdp', 'oauth-outbound', 'shared-signals'];
      const evidence = profiles.map(profile => {
        const path = 'scripts/faithnet-protocols/' + profile + '.mts';
        if (!existsSync(join(root, path))) return { profile, passed: false, detail: 'no reviewed peer or applicability probe' };
        const r = run(root, tsx, [path, '--release', runtimeSource(), federation]);
        const v = rows(r.stdout).at(-1);
        return { profile, passed: r.ok && v?.profile === profile && v.release === runtimeSource() &&
          ['verified', 'disabled'].includes(v.disposition) && typeof v.boundary === 'string' && v.boundary.length > 0,
          detail: v ?? 'probe did not complete' };
      });
      return ok(evidence.every(v => v.passed), evidence);
    });
  }
  check('release-still-serving', () => {
    const end = release();
    return ok(start.length === 2 && JSON.stringify(start) === JSON.stringify(end), end);
  });
  return { gate, observations };
}
