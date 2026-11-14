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
    ['features/people/invalid.ts', 'globalThis["fetch"]("/api/me");'],
    ['features/people/invalid.ts', 'new WebSocket("wss://example.com");'],
    ['features/people/invalid.ts', 'new window["EventSource"]("/api/events");'],
    ['shared/invalid.ts', 'window.postMessage({});'],
    ['shared/invalid.ts', 'globalThis.parent["postMessage"]({});'],
    ['shared/invalid.ts', 'iframe.contentWindow.postMessage({});'],
    ['shared/invalid.ts', 'window.localStorage.getItem("private");'],
    ['shared/invalid.ts', 'const storage = localStorage; storage.getItem("private");'],
    ['shared/invalid.ts', 'const storage = globalThis["sessionStorage"]; storage.getItem("private");'],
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
    const result = await lint.lintText(`
      export const load = () => fetch("/api/me");
      export const connect = () => new WebSocket("wss://example.com");
      export const loadStored = () => localStorage.getItem("private");
    `, {
      filePath: 'apps/frontend/src/adapters/account.ts',
    });
    expect(result.flatMap(item => item.messages)).toEqual([]);
  });

  it('allows locally shadowed browser global names', async () => {
    const result = await lint.lintText(`
      const fetch = () => "local";
      const WebSocket = class {};
      const localStorage = { getItem: () => null };
      fetch(); new WebSocket(); localStorage.getItem();
    `, { filePath: 'apps/frontend/src/shared/local.ts' });
    expect(result.flatMap(item => item.messages)).toEqual([]);
  });

  it('allows browser global names as plain object property keys', async () => {
    const result = await lint.lintText('export const labels = { localStorage: "browser", sessionStorage: "browser" };', {
      filePath: 'apps/frontend/src/shared/local.ts',
    });
    expect(result.flatMap(item => item.messages)).toEqual([]);
  });
});
