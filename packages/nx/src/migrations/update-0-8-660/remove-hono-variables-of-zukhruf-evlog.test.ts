import assert from 'node:assert/strict';

import { writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { loggingTs } from '../../generators/node-app/files.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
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

  const logs = await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import { FileSink, serverPreset } from '@zukhruf/evlog';
import { defineEvlog } from 'evlog';

// This module is imported by env.ts.
export const config = defineEvlog({ extends: serverPreset() });
export const sink = FileSink;
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:9 drops log of ContextVariableMap, which @zukhruf/evlog/hono declares`,
      `${prefix} ${path}:12 drops requestId of ContextVariableMap, which @zukhruf/evlog/hono declares`,
      `${prefix} ${path}:7 drops the declare module 'hono' block, which is empty now`,
      `${prefix} ${path}:3 drops the import of 'evlog/hono', which only those members read`,
      `${prefix} ${path}:4 drops the import of 'hono/request-id', which only those members read`,
    ],
  );
  assert.deepEqual(logs.warn, []);
});

test('the logging.ts that node-app wrote before #9225 becomes the one it writes now', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const path = 'apps/backend/src/logging.ts';
  const today = loggingTs('backend');
  tree.write(
    path,
    today.replace(
      "import { defineEvlog, initLogger, toLoggerConfig } from 'evlog';\n",
      `import { defineEvlog, initLogger, toLoggerConfig } from 'evlog';
import type { EvlogVariables } from 'evlog/hono';

declare module 'hono' {
  interface ContextVariableMap {
    log: EvlogVariables['Variables']['log'];
  }
}
`,
    ),
  );

  await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));

  assert.equal(tree.read(path, 'utf8'), today);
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

  const logs = await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));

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
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:6 drops log of ContextVariableMap, which @zukhruf/evlog/hono declares`,
      `${prefix} ${path}:1 drops the import of 'evlog/hono', which only those members read`,
    ],
  );
});

test('an optional log of a type of its own goes too, and a binding that other code reads keeps its import', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/server/package.json', {
    name: '@acme/server',
    dependencies: { '@zukhruf/evlog': '0.8.655' },
  });
  tree.write('apps/server/src/app.ts', app);
  const path = 'apps/server/src/logging.ts';
  tree.write(
    path,
    `import { type EvlogVariables, evlog } from 'evlog/hono';
import type { RequestLogger } from 'evlog';

declare module 'hono' {
  interface ContextVariableMap {
    log?: RequestLogger;
  }
}

export const middleware = evlog();
export type Variables = EvlogVariables;
`,
  );

  const logs = await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import { type EvlogVariables, evlog } from 'evlog/hono';

export const middleware = evlog();
export type Variables = EvlogVariables;
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:6 drops log of ContextVariableMap, which @zukhruf/evlog/hono declares`,
      `${prefix} ${path}:4 drops the declare module 'hono' block, which is empty now`,
      `${prefix} ${path}:2 drops the import of 'evlog', which only those members read`,
    ],
  );
});

test('a named binding that only the members read leaves an import whose other names stay', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/server/package.json', {
    name: '@acme/server',
    dependencies: { '@zukhruf/evlog': '0.8.655' },
  });
  tree.write('apps/server/src/app.ts', app);
  const path = 'apps/server/src/logging.ts';
  tree.write(
    path,
    `import { type EvlogVariables, evlog } from 'evlog/hono';

declare module 'hono' {
  interface ContextVariableMap {
    log: EvlogVariables['Variables']['log'];
  }
}

export const middleware = evlog();
`,
  );

  const logs = await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import { evlog } from 'evlog/hono';

export const middleware = evlog();
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:5 drops log of ContextVariableMap, which @zukhruf/evlog/hono declares`,
      `${prefix} ${path}:3 drops the declare module 'hono' block, which is empty now`,
      `${prefix} ${path}:1 drops EvlogVariables from the import of 'evlog/hono', which only those members read`,
    ],
  );
});

const declaration = `import type { EvlogVariables } from 'evlog/hono';

declare module 'hono' {
  interface ContextVariableMap {
    log: EvlogVariables['Variables']['log'];
  }
}

export {};
`;

test('a project without @zukhruf/evlog is untouched', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/server/package.json', {
    name: '@acme/server',
    dependencies: { evlog: '2.40.1' },
  });
  const path = 'apps/server/src/logging.ts';
  tree.write(path, declaration);

  const logs = await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));

  assert.equal(tree.read(path, 'utf8'), declaration);
  assert.deepEqual(logs.info, []);
  assert.deepEqual(logs.warn, []);
});

test('a project of which no file imports @zukhruf/evlog/hono keeps its block, logged', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/server/package.json', {
    name: '@acme/server',
    dependencies: { '@zukhruf/evlog': '0.8.655' },
  });
  const path = 'apps/server/src/logging.ts';
  tree.write(path, declaration);

  const logs = await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));

  assert.equal(tree.read(path, 'utf8'), declaration);
  assert.deepEqual(logs.info, []);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:5 declares log of ContextVariableMap, but no file of its project imports @zukhruf/evlog/hono, whose declaration would replace it, so it stays; import requestLogging() of @zukhruf/evlog/hono, then remove the members by hand.`,
    ],
  );
});

test('a file that would stop being a module keeps its block, logged', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/server/package.json', {
    name: '@acme/server',
    dependencies: { '@zukhruf/evlog': '0.8.655' },
  });
  tree.write('apps/server/src/app.ts', app);
  const path = 'apps/server/src/hono.d.ts';
  const before = `import type { EvlogVariables } from 'evlog/hono';

declare module 'hono' {
  interface ContextVariableMap {
    log: EvlogVariables['Variables']['log'];
    user: string;
  }
}
`;
  tree.write(path, before);

  const logs = await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(logs.info, []);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:5 declares log of ContextVariableMap, but without them and their imports the file is no module, where declare module 'hono' would declare the module instead of adding to it, so it stays; remove the members by hand.`,
    ],
  );
});

test('a file left with nothing goes', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/server/package.json', {
    name: '@acme/server',
    dependencies: { '@zukhruf/evlog': '0.8.655' },
  });
  tree.write('apps/server/src/app.ts', app);
  const path = 'apps/server/src/hono.d.ts';
  tree.write(
    path,
    `import type { EvlogVariables } from 'evlog/hono';

declare module 'hono' {
  interface ContextVariableMap {
    log: EvlogVariables['Variables']['log'];
  }
}
`,
  );

  const logs = await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));

  assert.equal(tree.exists(path), false);
  assert.equal(
    logs.info.at(-1)?.[0],
    `${prefix} ${path} goes, since nothing is left in it`,
  );
});

test('a second run changes nothing and logs nothing', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/server/package.json', {
    name: '@acme/server',
    dependencies: { '@zukhruf/evlog': '0.8.655' },
  });
  tree.write('apps/server/src/app.ts', app);
  const path = 'apps/server/src/logging.ts';
  tree.write(path, declaration);

  await captureLogs(() => removeHonoVariablesOfZukhrufEvlog(tree));
  const once = tree.read(path, 'utf8');
  const again = await captureLogs(() =>
    removeHonoVariablesOfZukhrufEvlog(tree),
  );

  assert.equal(once, 'export {};\n');
  assert.equal(tree.read(path, 'utf8'), once);
  assert.deepEqual(again.info, []);
  assert.deepEqual(again.warn, []);
});
