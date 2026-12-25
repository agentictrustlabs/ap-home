import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // The estate issuer's entrypoint and its clock extend Cloudflare's base classes, which exist only inside a
      // Worker. The stub keeps `ctx` and `env`, so the classes are tested over fakes.
      'cloudflare:workers': new URL('./test/support/cloudflare-workers.ts', import.meta.url).pathname,
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
  },
});
