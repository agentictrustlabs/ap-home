// Offline Node bundle. Resolve esbuild via the workspace's locked Wrangler.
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
  entryPoints:['src/evidence/email-server.ts','src/evidence/estate-server.ts','src/evidence/broker-lib.ts'],
  format:'esm',bundle:true,platform:'node',target:'node24',minify:true,legalComments:'external',
  outExtension:{'.js':'.mjs'},banner:{js:"import{createRequire as __makeRequire}from'node:module';const require=__makeRequire(import.meta.url);"},
});
const target=resolve(outdir,'node');
await copyFile(process.execPath,target+'.tmp');
await rename(target+'.tmp',target);
