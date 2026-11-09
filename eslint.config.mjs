import js from '@eslint/js';
import comments from '@eslint-community/eslint-plugin-eslint-comments';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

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
    '.data/', '.playwright-cli/', '.venv/', '.wrangler/', 'output/', 'test-results/', 'tmp/',
  ]),
  {
    files: ['**/*.{js,mjs,cjs,ts,mts,cts}'],
    extends: [js.configs.recommended],
    plugins: { 'eslint-comments': comments },
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
      reportUnusedInlineConfigs: 'error',
    },
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'eslint-comments/no-restricted-disable': ['error', 'eslint-comments/*', '@typescript-eslint/no-explicit-any'],
      'eslint-comments/no-unlimited-disable': 'error',
      'eslint-comments/no-use': ['error', { allow: ['eslint-disable-line', 'eslint-disable-next-line'] }],
      'eslint-comments/require-description': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-promise-executor-return': 'error',
      'no-return-assign': 'error',
      'no-shadow-restricted-names': 'error',
      'no-throw-literal': 'error',
      'no-unused-vars': ['error', unusedVariables],
      'no-var': 'error',
      'prefer-const': 'error',
      'radix': 'error',
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    ignores: ['apps/gateway/public/**'],
    languageOptions: { globals: globals.nodeBuiltin },
  },
  {
    files: ['apps/gateway/public/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['**/*.{ts,mts,cts}'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      'no-throw-literal': 'off',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false, checkThenables: true }],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-unused-vars': ['error', unusedVariables],
      '@typescript-eslint/only-throw-error': 'error',
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      // The tests deliberately construct partial platform mocks and malformed input.
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
);
