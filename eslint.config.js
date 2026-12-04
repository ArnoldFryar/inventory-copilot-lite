'use strict';

// ESLint flat config. Server code is CommonJS on Node 24; files in public/ are
// classic browser scripts that share globals through window.
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/**', 'public/assets/**', 'public/tailwind-ops-config.js'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Escapes inside regex character classes are harmless and common here.
      'no-useless-escape': 'off',
    },
  },
  {
    files: ['public/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules: {
      // Browser scripts expose modules as top-level globals for other scripts.
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', vars: 'local' }],
      'no-redeclare': 'off',
    },
  },
  {
    files: ['_test_*.js'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
];
