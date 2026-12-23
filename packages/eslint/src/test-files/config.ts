import nodeTest from 'eslint-node-test';

import { type Concept, enable } from '../concept.ts';
import { CONFIG_FILES, TESTS, TEST_SUPPORT } from '../files.ts';
import noVitestGlobals from './no-vitest-globals.ts';
import testsPlugin from './plugin.ts';

export const tests: Concept = {
  name: 'tests',
  applies: 'everywhere',
  rules: { 'no-vitest-globals': noVitestGlobals },
  config: (plugins) => [
    {
      name: 'zukhruf/tests/plugins',
      plugins: { ...plugins, tests: testsPlugin, 'node-test': nodeTest },
    },
    {
      name: 'zukhruf/tests',
      files: [...TESTS, ...TEST_SUPPORT],
      rules: {
        ...enable(testsPlugin.rules, 'error', 'tests'),
        // A warning until the repos write their dates as constants (ADR 0027).
        'tests/no-current-date': 'warn',
        // A warning until the repos wait on events and clocks (ADR 0030).
        'tests/no-sleep': 'warn',
        // One rule of eslint-node-test: an assertion on an error names the
        // error. A warning until the repos name theirs (ADR 0029).
        'node-test/require-throws-expectation': 'warn',
      },
    },
    {
      // Vitest reads its test options from a Vite or Vitest config.
      name: 'zukhruf/tests/vitest-config',
      files: CONFIG_FILES,
      rules: { 'zukhruf/no-vitest-globals': 'error' },
    },
  ],
};
