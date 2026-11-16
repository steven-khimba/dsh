import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import reactEventRules from '../scripts/react-event-rules.mjs';

const lint = new ESLint({
  overrideConfigFile: true,
  overrideConfig: [{
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { 'react-event': reactEventRules },
    rules: { 'react-event/no-current-target-after-await': 'error' },
  }],
});

async function messages(code: string) {
  const result = await lint.lintText(code, { filePath: 'apps/frontend/src/features/example/Form.tsx' });
  return result.flatMap(item => item.messages);
}

describe('React event lifetime lint policy', () => {
  it.each([
    'const save = async (event) => { await submit(); event.currentTarget.reset(); };',
    'const save = async (formEvent) => { if (ready) { await submit(); } formEvent["currentTarget"].reset(); };',
    'const save = async (event) => { try { await submit(); event.currentTarget.reset(); } finally {} };',
    'const save = async (evt) => { await submit(); evt.currentTarget.reset(); };',
    'const save = async (event) => { (await submit(), event.currentTarget.reset()); };',
  ])('rejects currentTarget access after a possible suspension', async code => {
    expect(await messages(code)).toEqual([
      expect.objectContaining({ ruleId: 'react-event/no-current-target-after-await' }),
    ]);
  });

  it.each([
    'const save = async (event) => { const form = event.currentTarget; await submit(); form.reset(); };',
    'const save = async (event) => { const value = event.currentTarget.value; await submit(value); };',
    'const save = async (event) => { await submit(event.currentTarget.value); };',
    'const save = async (event) => { if (ready) { await submit(); } else { event.currentTarget.reset(); } };',
    'const save = async (event) => { const nested = async () => { await submit(); }; event.currentTarget.reset(); return nested; };',
    'const inspect = async (record) => { await submit(); record.currentTarget; };',
  ])('allows access that is not after an await on the same path', async code => {
    expect(await messages(code)).toEqual([]);
  });
});
