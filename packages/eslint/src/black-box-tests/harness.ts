import type { Rule } from 'eslint';

import { matchesAnyGlob } from '../authoring/path-scope.ts';

/** Whether the linted file is outside the harness, the `testing` folder that starts the app and its services. */
export const outsideHarness = ({ filename }: Rule.RuleContext): boolean =>
  !matchesAnyGlob(filename, ['**/testing/**']);
