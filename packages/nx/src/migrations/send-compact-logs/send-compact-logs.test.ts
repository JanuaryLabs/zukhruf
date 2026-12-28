import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import sendCompactLogs from './send-compact-logs.ts';

const path = 'apps/backend/src/logging.ts';
const step = `send-compact-logs: ${path} lost the lines node-app wrote for the record shape of the logs, so it stays. By hand: give createOTLPDrain recordShape: 'compact' and semanticConventions: true, and read LogAttributes in each query of yours that reads Body, which is then only a summary`;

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

test('the logging.ts of 0.8.854 becomes the one of a fresh workspace, and a second run changes nothing', async () => {
  const tree = await backendToday();
  const fresh = fileContents(tree);
  restoreShape(tree);

  const first = await sendCompactLogs(tree);
  const migrated = fileContents(tree);
  const second = await sendCompactLogs(tree);

  assert.deepEqual(first.nextSteps, []);
  assert.deepEqual(migrated, fresh);
  assert.deepEqual(second.nextSteps, []);
  assert.deepEqual(fileContents(tree), migrated);
});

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

void test.each(
  [
    {
      change: 'gives its own reason for the old shape',
      from: '// evlog 3 changes both defaults, and with them the stored logs.',
      to: '// Our alerts read the body.',
    },
    {
      change: 'turned only the semantic conventions on',
      from: 'semanticConventions: false',
      to: 'semanticConventions: true',
    },
    {
      change: 'has no record shape, which evlog 2 reads as the old one',
      from: `          recordShape: 'json',\n`,
      to: '',
    },
  ],
  ({ change, from, to }) =>
    test(`a logging.ts that ${change} stays, with one next step`, async () => {
      const tree = await backendToday();
      restoreShape(tree);
      replaceIn(tree, 'src/logging.ts', [[from, to]]);
      const before = fileContents(tree);

      const { nextSteps } = await sendCompactLogs(tree);

      assert.deepEqual(nextSteps, [step]);
      assert.deepEqual(fileContents(tree), before);
    }),
);

void test.each(
  [
    {
      of: 'that has the new values under a comment of a person',
      from: '// The defaults of evlog 3: evlog 2.41 without them sends its old shape.',
      to: '// As evlog 3.',
    },
    {
      of: 'that sends no log over OTLP',
      from: /createOTLPDrain/g,
      to: 'ownDrain',
    },
  ],
  ({ of, from, to }) =>
    test(`a logging.ts ${of} stays with no step`, async () => {
      const tree = await backendToday();
      tree.write(path, generatedFile(tree, path).replace(from, to));
      const before = fileContents(tree);

      const { nextSteps } = await sendCompactLogs(tree);

      assert.deepEqual(nextSteps, []);
      assert.deepEqual(fileContents(tree), before);
    }),
);
