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
    // A test can pass without checking anything, such as one whose assertion is
    // in a branch that never runs (ADR 0034). The five rules that are off here
    // stay off.
    {
      name: 'zukhruf/tests/node-test',
      files: [...TESTS, ...TEST_SUPPORT],
      rules: {
        ...nodeTest.configs.recommended.rules,
        // It has no options, and it reports a test that asserts through a
        // helper or a RuleTester's run(), which the README asks a rule's test
        // to call.
        'node-test/require-assertion': 'off',
        // It reports `{ skip: condition }`, the one form a suite has to skip
        // its tests where Docker or an engine is missing.
        'node-test/no-skip-test': 'off',
        // The tests assert with node:assert. t.assert is for a plan and a
        // snapshot.
        'node-test/prefer-test-context-assert': 'off',
        // tests/no-global-test-mock reports the shared `mock`, and
        // tests/no-monkey-patch refuses the t.mock.method on a shared object
        // that this rule advises.
        'node-test/prefer-context-mock': 'off',
        // It has no options, and it takes each file of a folder named test,
        // such as the harness test/stack.ts, for a test file.
        // zukhruf/no-test-file-import of base reports the import of a real one.
        'node-test/no-import-test-files': 'off',
      },
    },
    {
      name: 'zukhruf/tests',
      files: [...TESTS, ...TEST_SUPPORT],
      rules: enable(testsPlugin.rules, 'tests'),
    },
    {
      // Vitest reads its test options from a Vite or Vitest config.
      name: 'zukhruf/tests/vitest-config',
      files: CONFIG_FILES,
      rules: { 'zukhruf/no-vitest-globals': 'error' },
    },
  ],
};
