import { defineConfig } from 'vitest/config';

export default defineConfig({
  // A suite that drives the Home's own ceremonies against a real InteractionsDO (grant-store-real-builder) reaches modules
  // that import .tsx files; Next leaves JSX untransformed (`jsx: preserve`), so transform it here as the Home's suite does.
  oxc: { jsx: { runtime: 'automatic' } },
  // Keep pnpm's git dependency path (which contains a literal #) out of Vite's
  // URL parser. Node resolves the package's actual exports via the workspace link.
  plugins: [{
    // A private test module, never part of a Worker, browser build or the
    // ordinary allowlist. Leave the production schemas and lookups intact.
    name: 'local-anvil-person-home',
    enforce: 'pre',
    transform(source, id) {
      if (!id.endsWith('/shared/src/person-access.ts?anvil-home')) return;
      const rows = 'Object.freeze([reservedTerms, ap3Terms, faithnetTerms])';
      if (!source.includes(rows)) throw Error('Update the synthetic Home fixture for the new estate registry');
      return source.replace(rows, `Object.freeze([reservedTerms, ap3Terms, faithnetTerms,
        Object.freeze({ ...reservedTerms, iss: 'https://home.example', chainId: 31337, estate: 'local-test' })])`);
    },
  }, {
    name: 'ap-network-native-import',
    enforce: 'pre',
    resolveId(id) {
      if (/^ap-network(\/(friends|proof|ethereum))?$/.test(id)) {
        const name = id.split('/')[1] ?? 'index';
        return new URL('./node_modules/ap-network/dist/' + name + '.js', import.meta.url).pathname;
      }
    },
  }],
  resolve: {
    alias: {
      // The workflow adapter imports Cloudflare's runtime modules, which only exist inside a Worker.
      // Tests exercise the ENGINE-FREE core (harness-workflow-core.test.ts, the four spec-362 gates);
      // the adapter itself just needs to be importable wherever index.ts is pulled in.
      'cloudflare:workers': new URL('./test/stubs/cloudflare-workers.ts', import.meta.url).pathname,
      'cloudflare:workflows': new URL('./test/stubs/cloudflare-workflows.ts', import.meta.url).pathname,
    },
  },
  test: {
    // Bound import-heavy Worker suites while pnpm also tests other packages.
    maxWorkers: process.env.CI ? 2 : 4,
    // One suite reaches the Home's `lib/chain.ts`, which REQUIRES a declared chain and throws without one:
    // there is no default, because a chain id is part of what a signature means (2026-10-14). The suite runs
    // against the committed faithchain table, so it says so rather than letting a default say it silently.
    // The suites pair the Home with FAITHNET's own runtime settings, so it bundles the record faithnet declares.
    env: { NEXT_PUBLIC_CHAIN_ID: '34348', NEXT_PUBLIC_DEPLOYMENT: 'faithchain-5' },
  },
});
