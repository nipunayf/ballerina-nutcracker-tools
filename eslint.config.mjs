import js from '@eslint/js';
import ts from 'typescript-eslint';
import globals from 'globals';

export default ts.config(
  {
    ignores: [
      'dist/**',
      'syntaxes/**',
      '.vscode-test-web/**',
      '.hosting-prototype/**',
      '.hosting/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...ts.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: { globals: globals.node },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: ['src/**/*.ts', 'web/**/*.js', 'web/**/*.ts', 'tests/hosting/*.mjs'],
    languageOptions: { globals: globals.browser },
  },
);
