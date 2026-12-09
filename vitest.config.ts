import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
import { transform } from 'esbuild';
export default defineConfig({
  // Vite 8's Oxc transform does not yet lower standard decorators for Node.
  plugins: [{
    name: 'lower-settings-decorators',
    enforce: 'pre',
    async transform(code, id) {
      if (!id.endsWith('/packages/hosted-office/src/read-only-settings.ts')) return;
      return transform(code, { loader: 'ts', target: 'es2023', sourcemap: true, sourcefile: id });
    },
  }],
  resolve: { alias: { 'cloudflare:workers': resolve('tests/cloudflare.ts'), '@cloudflare/containers': resolve('tests/containers.ts') } },
  test: {
    include: ['tests/**/*.test.ts'], testTimeout: 15000, restoreMocks: true, unstubGlobals: true,
    // No coverage gate: @vitest/coverage-v8 is not a dependency and the
    // previous thresholds never ran (see fixtodo §7). Reintroduce coverage
    // only together with the provider package and a wired `--coverage` run.
  },
});
