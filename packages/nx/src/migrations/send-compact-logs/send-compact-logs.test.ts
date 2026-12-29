import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import { backendToday } from '../../testing/backend-today.ts';
import { generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import sendCompactLogs from './send-compact-logs.ts';

const path = 'apps/backend/src/logging.ts';

/** Brings logging.ts back to the one of 0.8.854. */
function restoreShape(tree: Tree): void {
  replaceIn(tree, 'src/logging.ts', [
    [
      `          // The defaults of evlog 3: evlog 2.41 without them sends its old shape.
          recordShape: 'compact',
          semanticConventions: true,
`,
      `          // evlog 3 changes both defaults, and with them the stored logs.
          recordShape: 'json',
          semanticConventions: false,
`,
    ],
  ]);
}

test('a line that a person added elsewhere in logging.ts stays, and the shape moves', async () => {
  const tree = await backendToday();
  restoreShape(tree);
  replaceIn(tree, 'src/logging.ts', [
    ["exclude: ['/api/healthz',", "exclude: ['/api/healthz', '/api/metrics',"],
  ]);

  const { nextSteps } = await sendCompactLogs(tree);

  const logging = generatedFile(tree, path);
  assert.deepEqual(nextSteps, []);
  assert.match(logging, /'\/api\/metrics'/);
  assert.match(
    logging,
    /recordShape: 'compact',\n +semanticConventions: true,/,
  );
});
