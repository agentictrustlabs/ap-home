// The Worker runs a bundle, not these files. A class named like the package class it extends passes every unit test and
// fails in the bundle, where both end up with one name: the release was refused for it on 2026-12-28.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('wrangler/package.json'))('esbuild') as { build(o: object): Promise<{ outputFiles: { text: string }[] }> };
const A = `0x${'11'.repeat(20)}`;

it.each(['agent-runtime/src', 'vault/src', 'home/src/lib'])('%s/names-root-core.ts makes a client once bundled', async (dir) => {
  const entry = fileURLToPath(new URL(`../../${dir}/names-root-core.ts`, import.meta.url));
  const out = await build({ entryPoints: [entry], bundle: true, format: 'cjs', platform: 'node', keepNames: true, write: false, target: 'es2022' });
  const module = { exports: {} as { rootedNamingClient(root: () => null): new (o: object) => { resolveName: unknown } } };
  new Function('module', 'exports', 'require', out.outputFiles[0]!.text)(module, module.exports, require);
  const Client = module.exports.rootedNamingClient(() => null);
  expect(typeof new Client({ rpcUrl: 'https://x.example', chainId: 1, registry: A, universalResolver: A }).resolveName).toBe('function');
});
