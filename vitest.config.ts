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
    // Coverage is opt-in (`npx vitest run --coverage`, needs
    // @vitest/coverage-v8) so the default gate stays fast; thresholds guard
    // the gateway and adapter surfaces where regressions cost most.
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['apps/gateway/src/**', 'apps/frontend/src/adapters/**'],
      thresholds: { lines: 60, functions: 60, branches: 50 },
    },
  },
});
