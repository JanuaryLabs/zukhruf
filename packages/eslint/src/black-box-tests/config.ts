import { type Concept, enable } from '../concept.ts';
import { TESTS } from '../files.ts';
import testsPlugin from '../test-files/plugin.ts';
import { blackBoxTestRules } from './rules.ts';

/**
 * The tests of a server that use it only from outside, through a harness that
 * runs its real image (docs/adr/0033). The host gives their place.
 */
export const blackBoxTests: Concept = {
  name: 'black-box-tests',
  applies: 'by-place',
  rules: {},
  config: (plugins) => [
    {
      name: 'zukhruf/black-box-tests/plugins',
      plugins: { ...plugins, tests: testsPlugin },
    },
    {
      name: 'zukhruf/black-box-tests',
      files: TESTS,
      rules: enable(blackBoxTestRules, 'tests'),
    },
  ],
};
