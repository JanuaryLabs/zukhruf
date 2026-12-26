import e18e from '@e18e/eslint-plugin';
import type { RulesConfig } from '@eslint/core';
import type { ESLint, Linter } from 'eslint';
import unicorn from 'eslint-plugin-unicorn';
import { defineConfig } from 'eslint/config';

import { SOURCE, TYPESCRIPT } from '../files.ts';
import type { Namespace } from '../presets.ts';
import cryptoHash from './crypto-hash.ts';
import parseArgs from './parse-args.ts';
import preferErrorIsError from './prefer-error-is-error.ts';
import timersPromisesSetImmediate from './timers-promises-set-immediate.ts';
import topLevelAwait from './top-level-await.ts';
import typeStripping from './type-stripping.ts';

const rules = {
  'crypto-hash': cryptoHash,
  'parse-args': parseArgs,
  'prefer-error-is-error': preferErrorIsError,
  'timers-promises-set-immediate': timersPromisesSetImmediate,
  'top-level-await': topLevelAwait,
  'type-stripping': typeStripping,
};

const configs: Record<string, Linter.Config<RulesConfig>[]> = {};

/**
 * Modern Node: checks that report code a newer Node or JavaScript API can
 * replace. A new check joins this namespace (ADR 0008).
 */
const plugin = {
  meta: {
    name: '@zukhruf/eslint/modern-node',
    namespace: 'modern-node' satisfies Namespace,
  },
  rules,
  configs,
} satisfies ESLint.Plugin;

configs['recommended'] = defineConfig(
  {
    name: 'modern-node/recommended/plugins',
    plugins: { 'modern-node': plugin, e18e, unicorn },
  },
  {
    name: 'modern-node/recommended',
    files: SOURCE,
    extends: [e18e.configs.modernization],
    rules: {
      'modern-node/crypto-hash': 'error',
      'modern-node/parse-args': 'error',
      'modern-node/prefer-error-is-error': 'error',
      'modern-node/timers-promises-set-immediate': 'error',
      'modern-node/top-level-await': 'error',
      'modern-node/type-stripping': 'error',
      // The fixer changes a.concat(b) to [...a, b]. When b is an array, the
      // result changes and no error occurs.
      'e18e/prefer-spread-syntax': 'off',
      // @e18e/eslint-plugin 0.8.1: the fixer changes [...s].splice(0, 1), the
      // removed items, to s.toSpliced(0, 1), the remaining items.
      'e18e/prefer-array-to-spliced': 'off',
      // The fix gives unknown[], so the code does not compile.
      'e18e/prefer-array-fill': 'off',
      'e18e/prefer-exponentiation-operator': 'error',
      'e18e/prefer-flatmap-over-map-flat': 'error',
      'unicorn/no-new-buffer': 'error',
      'unicorn/prefer-abort-signal-any': 'error',
      'unicorn/prefer-array-from-async': 'error',
      'unicorn/prefer-group-by': 'error',
      'unicorn/prefer-import-meta-properties': 'error',
      'unicorn/prefer-iterator-helpers': 'error',
      'unicorn/prefer-promise-with-resolvers': 'error',
      'unicorn/prefer-set-methods': 'error',
      'unicorn/prefer-uint8array-hex': 'error',
      'unicorn/prefer-url-search-parameters': 'error',
    },
  },
  {
    name: 'modern-node/recommended/typescript',
    files: TYPESCRIPT,
    rules: {
      // Only types prove that a value has a disposer. In a JavaScript file the
      // rule reports each close(), and the fix throws at run time (ADR 0008).
      'unicorn/prefer-dispose': 'error',
    },
  },
);

export default plugin;
