import { type Concept, enable } from '../concept.ts';
import { TESTS, TEST_SUPPORT, TYPESCRIPT } from '../files.ts';
import noBareSpawn from './no-bare-spawn.ts';

const rules = { 'no-bare-spawn': noBareSpawn };

/** An app installed and launched outside a terminal, which gets the OS's minimal PATH. */
export const packagedApp: Concept = {
  name: 'packaged-app',
  applies: 'by-place',
  rules,
  config: (plugins) => [
    { name: 'zukhruf/packaged-app/plugins', plugins },
    {
      name: 'zukhruf/packaged-app',
      files: TYPESCRIPT,
      ignores: [...TESTS, ...TEST_SUPPORT],
      rules: enable(rules),
    },
  ],
};
