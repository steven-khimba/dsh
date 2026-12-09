import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import frontendRules from './scripts/frontend-rules.mjs';
import reactEventRules from './scripts/react-event-rules.mjs';

// React Hooks' published plugin type includes a nested `configs.flat` helper
// that is not an ESLint plugin config entry. Register only the plugin surface
// used by this repository so JavaScript typechecking can verify the config.
const reactHooksPlugin = { meta: reactHooks.meta, rules: reactHooks.rules };

const unusedVariables = {
  args: 'all',
  argsIgnorePattern: '^_',
  caughtErrors: 'all',
  caughtErrorsIgnorePattern: '^_',
  varsIgnorePattern: '^_',
  reportUsedIgnorePattern: true,
};

export default defineConfig(
  globalIgnores([
    '**/dist/', '**/coverage/', '**/__pycache__/',
    '.data/', '.playwright-cli/', '.playwright-mcp/', '.venv/', '.wrangler/', 'output/', 'test-results/', 'tmp/',
  ]),
  {
    files: ['**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}'],
    extends: [js.configs.recommended],
    linterOptions: { noInlineConfig: true },
    rules: {
      'array-callback-return': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-constructor-return': 'error',
      'no-eval': 'error',
      'no-extend-native': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-promise-executor-return': 'error',
      'no-return-assign': 'error',
      'no-sequences': 'error',
      'no-self-compare': 'error',
      'no-shadow-restricted-names': 'error',
      'no-template-curly-in-string': 'error',
      'no-throw-literal': 'error',
      'no-unmodified-loop-condition': 'error',
      'no-unassigned-vars': 'error',
      'no-unreachable-loop': 'error',
      'no-unused-vars': ['error', unusedVariables],
      'no-useless-assignment': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
      'radix': 'error',
    },
  },
  {
    files: ['**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}'],
    // The model test asserts that a JavaScript URL was removed from the response.
    ignores: ['tests/model.test.ts'],
    rules: { 'no-script-url': 'error' },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { globals: globals.nodeBuiltin },
  },
  {
    files: ['runtime/**/*.{js,mjs}', 'scripts/**/*.{js,mjs}', 'shared/**/*.{js,mjs}'],
    plugins: { '@typescript-eslint': tseslint.plugin },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false, checkThenables: true }],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/return-await': ['error', 'in-try-catch'],
    },
  },
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      'no-implied-eval': 'off',
      'no-throw-literal': 'off',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-array-delete': 'error',
      '@typescript-eslint/no-deprecated': 'error',
      '@typescript-eslint/no-duplicate-type-constituents': 'error',
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false, checkThenables: true }],
      '@typescript-eslint/no-for-in-array': 'error',
      '@typescript-eslint/no-implied-eval': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-unsafe-enum-comparison': 'error',
      '@typescript-eslint/no-unsafe-unary-minus': 'error',
      '@typescript-eslint/no-unused-vars': ['error', unusedVariables],
      '@typescript-eslint/only-throw-error': ['error', { allowThrowingAny: false }],
      '@typescript-eslint/return-await': ['error', 'in-try-catch'],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/use-unknown-in-catch-callback-variable': 'error',
    },
  },
  {
    files: ['apps/frontend/src/**/*.{ts,tsx}'],
    extends: [tseslint.configs.strictTypeChecked],
    plugins: { 'react-hooks': reactHooksPlugin, frontend: frontendRules, 'react-event': reactEventRules },
    languageOptions: { globals: globals.browser },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'frontend/boundaries': 'error',
      'react-event/no-current-target-after-await': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/ban-ts-comment': ['error', {
        'ts-expect-error': true, 'ts-ignore': true, 'ts-nocheck': true, 'ts-check': false,
      }],
    },
  },
  {
    files: ['apps/gateway/src/**/*.ts'],
    rules: {
      // Consume workspace packages through their published dist entrypoints,
      // never their source trees, so the gateway runs the versioned contract.
      'no-restricted-imports': ['error', { patterns: [{ group: ['**/packages/*/src/**'], message: 'Import workspace packages by package name (published dist entrypoints), not from their src trees.' }] }],
    },
  },
  {
    files: ['apps/gateway/src/**/*.ts', 'packages/*/src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      // The tests deliberately construct partial platform mocks and malformed input.
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    files: ['tests/frontend-*.test.ts'],
    languageOptions: {
      parserOptions: { projectService: false, project: './apps/frontend/tsconfig.json' },
    },
    rules: { '@typescript-eslint/no-explicit-any': 'error' },
  },
  {
    files: ['tests/frontend-browser/**/*.ts'],
    rules: { '@typescript-eslint/no-explicit-any': 'error' },
  },
);
