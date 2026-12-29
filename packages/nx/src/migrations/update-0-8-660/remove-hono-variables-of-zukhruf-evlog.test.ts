import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writeJson } from '@nx/devkit';

import { generatorTree } from '../../testing/generator-tree.ts';
import removeHonoVariablesOfZukhrufEvlog from './remove-hono-variables-of-zukhruf-evlog.ts';

const prefix = 'remove-hono-variables-of-zukhruf-evlog:';

const app = `import { requestLogging } from '@zukhruf/evlog/hono';
import { Hono } from 'hono';

export const app = new Hono().use(requestLogging({}));
`;

test('a declare block of log and requestId, as semantic-layer wrote it, goes with the comment above it and its two imports', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/server/package.json', {
    name: '@acme/server',
    dependencies: { '@zukhruf/evlog': '0.8.655' },
  });
  tree.write('apps/server/src/app.ts', app);
  const path = 'apps/server/src/logging.ts';
  tree.write(
    path,
    `import { FileSink, serverPreset } from '@zukhruf/evlog';
import { defineEvlog } from 'evlog';
import type { EvlogVariables } from 'evlog/hono';
import type { RequestIdVariables } from 'hono/request-id';

// The variables that requestLogging() sets.
declare module 'hono' {
  interface ContextVariableMap {
    log: EvlogVariables['Variables']['log'];
    // requestLogging() sets it through hono/request-id, which declares no
    // variable of its own.
    requestId: RequestIdVariables['requestId'];
  }
}

// This module is imported by env.ts.
export const config = defineEvlog({ extends: serverPreset() });
export const sink = FileSink;
`,
  );

  const { nextSteps } = await removeHonoVariablesOfZukhrufEvlog(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { FileSink, serverPreset } from '@zukhruf/evlog';
import { defineEvlog } from 'evlog';

// This module is imported by env.ts.
export const config = defineEvlog({ extends: serverPreset() });
export const sink = FileSink;
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:9 drops log of ContextVariableMap, which @zukhruf/evlog/hono declares`,
    `${prefix} ${path}:12 drops requestId of ContextVariableMap, which @zukhruf/evlog/hono declares`,
    `${prefix} ${path}:7 drops the declare module 'hono' block, which is empty now`,
    `${prefix} ${path}:3 drops the import of 'evlog/hono', which only those members read`,
    `${prefix} ${path}:4 drops the import of 'hono/request-id', which only those members read`,
  ]);
});

test('a block with another member keeps it and the import that member reads', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/server/package.json', {
    name: '@acme/server',
    dependencies: { '@zukhruf/evlog': '0.8.655' },
  });
  tree.write('apps/server/src/app.ts', app);
  const path = 'apps/server/src/variables.ts';
  tree.write(
    path,
    `import type { EvlogVariables } from 'evlog/hono';
import type { User } from './user.ts';

declare module 'hono' {
  interface ContextVariableMap {
    log: EvlogVariables['Variables']['log'];
    user: User;
  }
}
`,
  );

  const { nextSteps } = await removeHonoVariablesOfZukhrufEvlog(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { User } from './user.ts';

declare module 'hono' {
  interface ContextVariableMap {
    user: User;
  }
}
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:6 drops log of ContextVariableMap, which @zukhruf/evlog/hono declares`,
    `${prefix} ${path}:1 drops the import of 'evlog/hono', which only those members read`,
  ]);
});
