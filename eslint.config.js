// ESLint (Flat Config): empfohlene Regeln für JS und TypeScript.
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'node_modules', 'test-results', 'playwright-report', 'src-tauri/target', 'src-tauri/gen'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    languageOptions: { globals: globals.browser },
  },
  {
    // Node-Skripte und End-to-End-Tests, deren page.evaluate-Callbacks im Browser laufen
    files: ['scripts/**/*.mjs', 'mockups/**/*.mjs', 'e2e/**/*.ts', 'playwright.config.ts'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    files: ['public/sw.js'],
    languageOptions: { globals: globals.serviceworker },
  },
  {
    files: ['public/recorder-worklet.js'],
    languageOptions: {
      globals: { ...globals.audioWorklet, AudioWorkletProcessor: 'readonly', registerProcessor: 'readonly', currentTime: 'readonly' },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-expressions': ['error', { allowShortCircuit: true, allowTernary: true }],
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
);
