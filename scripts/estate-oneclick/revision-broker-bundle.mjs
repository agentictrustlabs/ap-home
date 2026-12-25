// One offline Node bundle of the estate revision evidence broker (apps/agent-runtime/src/evidence/revision-server.ts,
// loopback port 8799) for the operator's machine. It builds a file and prints its SHA-256; it installs nothing and
// calls nothing. The operator copies the file and pins the digest in the service unit's install step.
//
//   node scripts/estate-oneclick/revision-broker-bundle.mjs [outDir]      default: .revision-broker/
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const runtime = fileURLToPath(new URL('../../apps/agent-runtime/', import.meta.url));
const require = createRequire(runtime + 'package.json');
// esbuild as Wrangler locks it: no new dependency.
const { build } = createRequire(require.resolve('wrangler'))('esbuild');
const outdir = resolve(process.argv[2] ?? fileURLToPath(new URL('../../.revision-broker/', import.meta.url)));
await build({
  absWorkingDir: runtime, outdir, entryPoints: { 'revision-server': 'src/evidence/revision-server.ts' },
  format: 'esm', bundle: true, platform: 'node', target: 'node24', minify: true, legalComments: 'external',
  outExtension: { '.js': '.mjs' },
  banner: { js: "import{createRequire as __makeRequire}from'node:module';const require=__makeRequire(import.meta.url);" },
});
const file = resolve(outdir, 'revision-server.mjs');
console.log(JSON.stringify({ file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') }));
