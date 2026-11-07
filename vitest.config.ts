import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
export default defineConfig({ resolve: { alias: { 'cloudflare:workers': resolve('tests/cloudflare.ts'), '@cloudflare/containers': resolve('tests/containers.ts') } }, test: { include: ['tests/**/*.test.ts'], testTimeout: 15000, restoreMocks: true, unstubGlobals: true } });
