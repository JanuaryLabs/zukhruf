import type { RulesConfig } from '@eslint/core';
import type { ESLint, Linter } from 'eslint';
import esx from 'eslint-plugin-es-x';
import importX from 'eslint-plugin-import-x';

import {
  CONFIG_FILES,
  SCRIPTS,
  SOURCE,
  TESTS,
  TEST_SUPPORT,
} from '../files.ts';
import type { Namespace } from '../presets.ts';
import noCompactNotation from './no-compact-notation.ts';
import noMissingConsole from './no-missing-console.ts';

const rules = {
  'no-compact-notation': noCompactNotation,
  'no-missing-console': noMissingConsole,
};

const configs: Record<string, Linter.Config<RulesConfig>[]> = {};

/**
 * Hermes: the JavaScript engine of React Native. Code that ships in the app
 * runs without Node's built-in modules, with only part of `Intl`, and with a
 * console that lacks some methods in release builds. Tests, config files and
 * scripts run in Node, so they are left alone.
 */
const plugin = {
  meta: {
    name: '@zukhruf/eslint/react-native',
    namespace: 'hermes' satisfies Namespace,
  },
  rules,
  configs,
} satisfies ESLint.Plugin;

configs['recommended'] = [
  {
    name: 'hermes/recommended/plugins',
    plugins: { hermes: plugin, 'es-x': esx, 'import-x': importX },
  },
  {
    name: 'hermes/recommended',
    files: SOURCE,
    ignores: [...TESTS, ...TEST_SUPPORT, ...CONFIG_FILES, ...SCRIPTS],
    rules: {
      'hermes/no-missing-console': 'error',
      'hermes/no-compact-notation': 'error',
      // Hermes implements Collator, DateTimeFormat and NumberFormat only.
      'es-x/no-intl-displaynames': 'error',
      'es-x/no-intl-durationformat': 'error',
      'es-x/no-intl-listformat': 'error',
      'es-x/no-intl-locale': 'error',
      'es-x/no-intl-pluralrules': 'error',
      'es-x/no-intl-relativetimeformat': 'error',
      'es-x/no-intl-segmenter': 'error',
      'import-x/no-nodejs-modules': 'error',
    },
  },
];

export default plugin;
