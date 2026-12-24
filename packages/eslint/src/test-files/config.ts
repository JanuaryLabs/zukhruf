import nodeTest from 'eslint-node-test';

import { type Concept, enable } from '../concept.ts';
import { CONFIG_FILES, TESTS, TEST_SUPPORT } from '../files.ts';
import noVitestGlobals from './no-vitest-globals.ts';
import testsPlugin, { everyTestRules } from './plugin.ts';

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
        ...enable(everyTestRules, 'tests'),
        // One rule of eslint-node-test: an assertion on an error names the
        // error (ADR 0029).
        'node-test/require-throws-expectation': 'error',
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
