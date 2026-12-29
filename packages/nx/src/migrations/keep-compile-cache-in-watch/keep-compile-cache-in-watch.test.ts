import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import { backendToday } from '../../testing/backend-today.ts';
import { generatedFile } from '../../testing/generator-tree.ts';
import { replaceText } from '../../testing/replace-in.ts';
import { restoreWatchWithoutCompileCache } from '../../testing/restore-watch-without-compile-cache.ts';
import keepCompileCacheInWatch from './keep-compile-cache-in-watch.ts';

const line =
  '      NODE_COMPILE_CACHE: ${BACKEND_WATCH:+/tmp/node-compile-cache}\n';
const logLevel = '      OTEL_LOG_LEVEL: ${OTEL_LOG_LEVEL:-warn}\n';
const environment = `    environment:
      NODE_ENV: production
      NODE_NO_WARNINGS: '1'
${logLevel}`;

/** The workspace of `backendToday` before this migration. */
async function before(): Promise<Tree> {
  const tree = await backendToday();
  restoreWatchWithoutCompileCache(tree);
  assert.doesNotMatch(generatedFile(tree, 'compose.yml'), /NODE_COMPILE_CACHE/);
  return tree;
}

test('the keys, the values and the comments of a person stay', async () => {
  const tree = await before();
  replaceText(
    tree,
    'compose.yml',
    environment,
    `    # Ours.
    environment:
      NODE_ENV: development # for the stack traces
      # Read by our script.
      OURS: '0123'
${logLevel}`,
  );
  const own = generatedFile(tree, 'compose.yml');

  const { nextSteps } = await keepCompileCacheInWatch(tree);

  assert.equal(
    generatedFile(tree, 'compose.yml'),
    own.replace('    environment:\n      NODE_ENV: dev', (first) =>
      first.replace('      ', () => `${line}      `),
    ),
  );
  assert.deepEqual(nextSteps, []);
});
