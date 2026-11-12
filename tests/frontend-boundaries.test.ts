import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import frontendRules from '../scripts/frontend-rules.mjs';

const lint = new ESLint({
  overrideConfigFile: true,
  overrideConfig: [{
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { frontend: frontendRules },
    rules: { 'frontend/boundaries': 'error' },
  }],
});

describe('frontend dependency boundaries', () => {
  it.each([
    ['features/people/invalid.ts', 'fetch("/api/me");'],
    ['shared/invalid.ts', 'window.postMessage({});'],
    ['shared/invalid.ts', 'window.localStorage.getItem("private");'],
    ['shared/invalid.ts', 'import fs from "node:fs";'],
    ['shared/invalid.ts', 'const name = "x"; import(name);'],
    ['shared/invalid.ts', 'import { createOfficeClient } from "../adapters/office-client.js";'],
    ['shared/invalid.ts', 'export * from "../adapters/office-client.js";'],
    ['shared/invalid.ts', 'export type { OfficeClient } from "../adapters/office-client.js";'],
    ['adapters/invalid.ts', 'import { App } from "../ui/App.js";'],
    ['shared/invalid.ts', 'import { App } from "../ui/App.js";'],
    ['features/people/invalid.ts', 'import { TodayPage } from "../today/TodayPage.js";'],
    ['shared/invalid.tsx', 'const view = <div dangerouslySetInnerHTML={{ __html: "unsafe" }} />;'],
  ])('rejects the forbidden operation in %s', async (name, code) => {
    const result = await lint.lintText(code, { filePath: `apps/frontend/src/${name}` });
    expect(result.flatMap(item => item.messages).some(message => message.ruleId === 'frontend/boundaries')).toBe(true);
  });

  it('allows a typed adapter to own browser operations', async () => {
    const result = await lint.lintText('export const load = () => fetch("/api/me");', {
      filePath: 'apps/frontend/src/adapters/account.ts',
    });
    expect(result.flatMap(item => item.messages)).toEqual([]);
  });
});
