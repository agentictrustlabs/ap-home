// Offline Node bundles for the operator's custody-side host. Resolve esbuild via the workspace's locked Wrangler.
//
//   node scripts-build-email-broker.mjs <outdir>         (Node 24; run in apps/agent-runtime)
//
// It writes, into <outdir>:
//   email-server.mjs                the email station's authority
//   estate-server.mjs               the estate station's authority: issuance evidence and the issuing signature (8791)
//   estate-publication-server.mjs   the estate station's publication half: the three status lists, the revision and
//                                   the accreditor lists (8799)
//   release-server.mjs              the release signer: ONE process for every estate on a key service (8800)
//   broker-lib.mjs                  the operator tools' shared library
//   node                            the Node binary this build ran on, for the service units
// It builds files only: it installs nothing and calls nothing.
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {copyFile,rename} from 'node:fs/promises';
const require=createRequire(import.meta.url);
const {build}=createRequire(require.resolve('wrangler'))('esbuild');
if(process.versions.node.split('.')[0]!=='24'||!process.argv[2]) throw Error('Use Node 24 and an output directory');
const outdir=resolve(process.argv[2]);
await build({
  absWorkingDir:fileURLToPath(new URL('.',import.meta.url)),outdir,
  entryPoints:['src/evidence/email-server.ts','src/evidence/estate-server.ts','src/evidence/estate-publication-server.ts','src/evidence/release-server.ts','src/evidence/broker-lib.ts'],
  format:'esm',bundle:true,platform:'node',target:'node24',minify:true,legalComments:'external',
  outExtension:{'.js':'.mjs'},banner:{js:"import{createRequire as __makeRequire}from'node:module';const require=__makeRequire(import.meta.url);"},
});
const target=resolve(outdir,'node');
await copyFile(process.execPath,target+'.tmp');
await rename(target+'.tmp',target);
