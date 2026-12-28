import { type Concept, enable } from '../concept.ts';
import { CONFIG_FILES, TESTS, TEST_SUPPORT, TYPESCRIPT } from '../files.ts';
import noDefaultForPathEnv from './no-default-for-path-env.ts';
import noProcessEnvAlias from './no-process-env-alias.ts';
import noSingleEnvReadWrapper from './no-single-env-read-wrapper.ts';
import noUndeclaredProcessEnv from './no-undeclared-process-env.ts';

const rules = {
  'no-undeclared-process-env': noUndeclaredProcessEnv,
  'no-single-env-read-wrapper': noSingleEnvReadWrapper,
  'no-process-env-alias': noProcessEnvAlias,
  'no-default-for-path-env': noDefaultForPathEnv,
};

/**
 * A service that validates its environment once, in a startup zod schema
 * (`const env = z.object({...})`), and reads it only through declared keys.
 * `settings.env.startupFile` names that file when it is not `src/startup.ts`.
 */
export const env: Concept = {
  name: 'env',
  applies: 'by-place',
  rules,
  config: (plugins) => [
    { name: 'zukhruf/env/plugins', plugins },
    {
      name: 'zukhruf/env',
      files: TYPESCRIPT,
      // A tool config runs at build time, with no startup env schema.
      ignores: [...TESTS, ...TEST_SUPPORT, ...CONFIG_FILES],
      rules: enable(rules),
    },
  ],
};
