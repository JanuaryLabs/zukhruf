import { test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './type-stripping.ts';

const BODY = `export const port: number = 3000;`;

test('type-stripping reports an interpreter line that starts a TypeScript runner and passes one that starts node', () => {
  typescriptRuleTester().run('type-stripping', rule, {
    valid: [
      { code: `#!/usr/bin/env node\n${BODY}` },
      { code: `#!/usr/bin/env -S node --watch --env-file=.env\n${BODY}` },
      { code: `#!/usr/bin/env -S node --import ./instrument.ts\n${BODY}` },
      { code: `#!/usr/local/bin/node\n${BODY}` },
      { code: `#!/bin/sh\n${BODY}` },
      { code: `#!/usr/bin/env -S pnpm exec node --import ./setup.ts\n${BODY}` },
      { code: `#!/usr/bin/env -S npm run start\n${BODY}` },
      { code: BODY },
      // Only the first line is an interpreter line.
      { code: `${BODY}\n// #!/usr/bin/env tsx` },
      // A module whose name only starts like a runner.
      { code: `#!/usr/bin/env -S node --import tsx-dom\n${BODY}` },
    ],
    invalid: [
      ['#!/usr/bin/env tsx', 'tsx'],
      ['#!/usr/bin/env -S tsx watch --env-file=.env', 'tsx'],
      ['#!/usr/bin/env -S NODE_ENV=production tsx', 'tsx'],
      ['#!/usr/local/bin/tsx', 'tsx'],
      ['#! /usr/bin/env ts-node', 'ts-node'],
      ['#!/usr/bin/env ts-node-esm', 'ts-node'],
      ['#!/usr/bin/env -S tsnd --respawn', 'ts-node-dev'],
      ['#!/usr/bin/env esno', 'esno'],
      [
        '#!/usr/bin/env -S NODE_NO_WARNINGS=1 pnpm ts-node-esm --files',
        'ts-node',
      ],
      ['#!/usr/bin/env -S npx --yes tsx', 'tsx'],
      ['#!/usr/bin/env -S pnpm exec tsx', 'tsx'],
      ['#!/usr/bin/env -S yarn dlx tsx', 'tsx'],
      ['#!/usr/bin/env swc-node', '@swc/register'],
      ['#!/usr/bin/env -S node --import tsx', 'tsx'],
      ['#!/usr/bin/env -S node --import=tsx/esm', 'tsx'],
      ['#!/usr/bin/env -S node -r ts-node/register', 'ts-node'],
      ['#!/usr/bin/env -S node --loader ts-node/esm', 'ts-node'],
      [
        '#!/usr/bin/env -S node --import @swc-node/register/esm-register',
        '@swc-node/register',
      ],
      ['#!/usr/bin/env -S node -r esbuild-register', 'esbuild-register'],
    ].map(([shebang = '', runner]) => ({
      code: `${shebang}\n${BODY}`,
      errors: [
        {
          messageId: 'runner',
          data: { runner },
          line: 1,
          column: 1,
          endLine: 1,
          endColumn: shebang.length + 1,
        },
      ],
    })),
  });
});
