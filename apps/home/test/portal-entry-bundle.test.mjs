// Exercise the real browser import graph without running a broker or compiling
// all of Next. A dependency behind an import() must not leak in via a barrel.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const home = new URL('../', import.meta.url);
const { build } = createRequire(createRequire(new URL('../../package.json', home)).resolve('tsx'))('esbuild');

test('the signed-out portal includes email entry but defers member and deployment code', async () => {
  const { metafile: { outputs } } = await build({
    absWorkingDir: fileURLToPath(home),
    entryPoints: ['app/(portal)/PortalLayout.tsx', 'app/(portal)/page.tsx'],
    bundle: true, splitting: true, format: 'esm', platform: 'browser', jsx: 'automatic',
    metafile: true, write: false, outdir: 'out', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.NEXT_PUBLIC_ACCOUNT_FIRST_HOME': '"1"', 'process.env': '{}' },
  });
  const start = new Set(Object.keys(outputs).filter(path =>
    ['app/(portal)/PortalLayout.tsx', 'app/(portal)/page.tsx'].includes(outputs[path].entryPoint)));
  assert.equal(start.size, 2);
  const initial = new Set();
  for (const path of start) {
    const chunk = outputs[path];
    for (const entry of chunk.imports) if (!entry.external && entry.kind !== 'dynamic-import') start.add(entry.path);
    for (const [name, input] of Object.entries(chunk.inputs)) if (input.bytesInOutput) initial.add(name);
  }
  assert.ok(initial.has('src/components/portal/EmailAuthCard.tsx'));
  const all = Object.values(outputs).flatMap(chunk => Object.keys(chunk.inputs));
  for (const deferred of ['app/(portal)/HomeDashboard.tsx', 'src/components/portal/ManagedAgents.tsx',
    'src/components/onboarding/RecognizedEnroll.tsx', 'src/home/treasury-birthright.ts',
    'src/lib/client-defaults.ts', 'src/components/onboarding/GoogleSecureHome.tsx']) {
    assert.ok(all.includes(deferred), deferred + ' must remain available');
    assert.ok(!initial.has(deferred), deferred + ' loaded before sign-in');
  }
});
