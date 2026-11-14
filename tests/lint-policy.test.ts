import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const lint = new ESLint({ overrideConfigFile: 'eslint.config.mjs' });

async function ruleIds(code: string, filePath: string): Promise<Set<string | null>> {
  const results = await lint.lintText(code, { filePath });
  return new Set(results.flatMap(result => result.messages.map(message => message.ruleId)));
}

describe('repository lint policy', () => {
  it('rejects unsafe values in production backend TypeScript', async () => {
    const rules = await ruleIds(`
      export function unsafeValue(raw: string): string {
        const value = JSON.parse(raw);
        return value.name;
      }
    `, 'apps/gateway/src/connections.ts');

    expect(rules).toContain('@typescript-eslint/no-unsafe-assignment');
    expect(rules).toContain('@typescript-eslint/no-unsafe-member-access');
    expect(rules).toContain('@typescript-eslint/no-unsafe-return');
  });

  it.each([
    'runtime/persona.mjs',
    'scripts/keygen.mjs',
    'shared/encryption-keys.mjs',
  ])('rejects unhandled promises in %s', async filePath => {
    const rules = await ruleIds(`
      async function pending() { return 1; }
      pending();
    `, filePath);

    expect(rules).toContain('@typescript-eslint/no-floating-promises');
  });

  it('rejects forbidden browser effects outside frontend adapters', async () => {
    const rules = await ruleIds('export const connect = () => new WebSocket("wss://example.invalid");',
      'apps/frontend/src/features/people/PeoplePage.tsx');

    expect(rules).toContain('frontend/boundaries');
  });

  it.each([
    ['runtime/persona.mjs', 'async function pending() { return 1; }\nawait pending();'],
    ['scripts/keygen.mjs', 'async function pending() { return 1; }\nawait pending();'],
    ['shared/encryption-keys.mjs', 'async function pending() { return 1; }\nawait pending();'],
    ['apps/frontend/src/adapters/people-client.ts', 'export const connect = (): WebSocket => new WebSocket("wss://example.invalid");'],
  ])('allows the corresponding handled pattern in %s', async (filePath, code) => {
    expect(await ruleIds(code, filePath)).toEqual(new Set());
  });
});
