import assert from 'node:assert/strict';

import { type Tree, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import moveMutexDatabaseStoresToDatabase from '../update-0-8-670/move-mutex-database-stores-to-database.ts';
import addClockToNodePostgresQueryable from './add-clock-to-node-postgres-queryable.ts';

const prefix = 'add-clock-to-node-postgres-queryable:';
const globalClock = 'pass globalThis as the clock after the pool';
const callerClock =
  'take a Clock of @zukhruf/async from the caller and pass it after the pool, never globalThis (zukhruf root ADR 0004)';

/** A workspace with the app apps/api, the library libs/db and the project libs/old, which declares no projectType. */
function workspace(): Tree {
  const tree = generatorTree();
  for (const [root, projectType] of [
    ['apps/api', 'application'],
    ['libs/db', 'library'],
    ['libs/old', undefined],
  ] as const)
    writeJson(tree, `${root}/project.json`, {
      name: root.replace('/', '-'),
      projectType,
    });
  return tree;
}

void test.each(
  [
    {
      title: 'an app',
      path: 'apps/api/src/database.ts',
      before: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import pg from 'pg';

export const source = new NodePostgresQueryable(new pg.Pool({ max: 4 }));
`,
      after: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import pg from 'pg';

export const source = new NodePostgresQueryable(new pg.Pool({ max: 4 }), globalThis);
`,
      steps: [
        '4 passes globalThis to new NodePostgresQueryable(…) as its clock',
      ],
    },
    {
      title: 'an app that imports the class under an alias',
      path: 'apps/api/src/database.ts',
      before: `import { NodePostgresQueryable as Source } from "@zukhruf/sql/pg";

export const source = new Source(
  pool, // the pool of the app
);
`,
      after: `import { NodePostgresQueryable as Source } from "@zukhruf/sql/pg";

export const source = new Source(
  pool, globalThis, // the pool of the app
);
`,
      steps: ['3 passes globalThis to new Source(…) as its clock'],
    },
    ...[
      'libs/db/src/store.test.ts',
      'libs/db/src/testing/database.ts',
      'libs/db/scripts/seed.ts',
      'libs/old/src/store.spec.ts',
      'tools/seed.ts',
    ].map((path) => ({
      title: path,
      path,
      before: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

await using source = open(new NodePostgresQueryable(pool));
`,
      after: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

await using source = open(new NodePostgresQueryable(pool, globalThis));
`,
      steps: [
        '3 passes globalThis to new NodePostgresQueryable(…) as its clock',
      ],
    })),
  ],
  ({ title, path, before, after, steps }) =>
    test(`in ${title}, a call with only a pool gets globalThis as its clock, and a second run changes nothing`, async () => {
      const tree = workspace();
      tree.write(path, before);

      const first = await addClockToNodePostgresQueryable(tree);
      const text = tree.read(path, 'utf8');
      const second = await addClockToNodePostgresQueryable(tree);

      assert.equal(text, after);
      assert.deepEqual(
        first.nextSteps,
        steps.map((step) => `${prefix} ${path}:${step}`),
      );
      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(second.nextSteps, []);
    }),
);

void test.each(
  [
    {
      title: 'a call in the shipped code of a library',
      path: 'libs/db/src/store.ts',
      code: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export const open = (pool: Pool) => new NodePostgresQueryable(pool);
`,
      steps: [
        `3 new NodePostgresQueryable(…) has no clock and is shipped code of the library libs/db, so it stays; ${callerClock} by hand.`,
      ],
    },
    {
      title: 'a call in a project that declares no projectType',
      path: 'libs/old/src/store.ts',
      code: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export const open = (pool: Pool) => new NodePostgresQueryable(pool);
`,
      steps: [
        `3 new NodePostgresQueryable(…) has no clock and is in libs/old, which declares no projectType, so it stays; ${globalClock} if libs/old is an app, else ${callerClock} by hand.`,
      ],
    },
    {
      title: 'a spread argument',
      path: 'apps/api/src/database.ts',
      code: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export const source = new NodePostgresQueryable(...given);
`,
      steps: [
        `3 new NodePostgresQueryable(…) takes a spread argument, so it stays; ${globalClock} by hand.`,
      ],
    },
    {
      title: 'a subclass, with a constructor or without',
      path: 'apps/api/src/database.ts',
      code: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export class Named extends NodePostgresQueryable {
  constructor(pool: Pool, readonly name: string) {
    super(pool);
  }
}
export class Plain extends NodePostgresQueryable {}
`,
      steps: [
        `5 super(…) of NodePostgresQueryable has no clock, so it stays; ${globalClock} by hand.`,
        `8 a subclass takes the arguments of NodePostgresQueryable, which needs a clock now, so it stays; where the subclass is built, ${globalClock} by hand.`,
      ],
    },
    {
      title: 'a namespace import and an import()',
      path: 'apps/api/src/database.ts',
      code: `import * as sql from '@zukhruf/sql/pg';

export const source = new sql.NodePostgresQueryable(pool);
export const later = await import('@zukhruf/sql/pg');
`,
      steps: [
        `1 imports '@zukhruf/sql/pg' as a namespace, so it stays; where the file builds NodePostgresQueryable, ${globalClock} by hand.`,
        `4 loads '@zukhruf/sql/pg' with import(), so it stays; where the file builds NodePostgresQueryable, ${globalClock} by hand.`,
      ],
    },
    {
      title: 'a re-export of the class or of the whole module',
      path: 'libs/db/src/index.ts',
      code: `export { NodePostgresQueryable } from '@zukhruf/sql/pg';
export * from '@zukhruf/sql/pg';
export type { PostgresRow } from '@zukhruf/sql/pg';
`,
      steps: [1, 2].map(
        (line) =>
          `${line} re-exports NodePostgresQueryable of '@zukhruf/sql/pg', so it stays; where a module builds it through this file, ${callerClock} by hand.`,
      ),
    },
    {
      title: 'the class as a value',
      path: 'apps/api/src/database.ts',
      code: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export const source = build(NodePostgresQueryable, pool);
export const drivers = { NodePostgresQueryable };
export { NodePostgresQueryable };
`,
      steps: [3, 4, 5].map(
        (line) =>
          `${line} reads NodePostgresQueryable as a value, so it stays; where that value is built, ${globalClock} by hand.`,
      ),
    },
    {
      title: 'a call in a file that binds globalThis again',
      path: 'apps/api/src/database.ts',
      code: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export function open(globalThis: Window) {
  return new NodePostgresQueryable(globalThis.pool);
}
`,
      steps: [
        `4 new NodePostgresQueryable(…) has no clock, and the file binds globalThis itself, so it stays; ${globalClock} by hand.`,
      ],
    },
    {
      title: 'a call in a file that binds the name of the class again',
      path: 'apps/api/src/database.ts',
      code: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export function open({ NodePostgresQueryable }: Drivers) {
  return new NodePostgresQueryable(pool);
}
`,
      steps: [
        `4 new NodePostgresQueryable(…) has no clock, and the file binds NodePostgresQueryable itself, so it stays; ${globalClock} by hand.`,
      ],
    },
  ],
  ({ title, path, code, steps }) =>
    test(`${title} stays, and a next step says what to do by hand`, async () => {
      const tree = workspace();
      tree.write(path, code);

      const { nextSteps } = await addClockToNodePostgresQueryable(tree);

      assert.equal(tree.read(path, 'utf8'), code);
      assert.deepEqual(
        nextSteps,
        steps.map((step) => `${prefix} ${path}:${step}`),
      );
    }),
);

test('a call with a clock, a use as a type, the class of another module and a file under dist stay, with no next step', async () => {
  const tree = workspace();
  const files = new Map([
    [
      'libs/db/src/store.ts',
      `import { NodePostgresQueryable, type PostgresRow } from '@zukhruf/sql/pg';

export type Source = NodePostgresQueryable | InstanceType<typeof NodePostgresQueryable>;
export const open = (pool: Pool, clock: Clock) => new NodePostgresQueryable(pool, clock);
export const isPg = (source: unknown) => source instanceof NodePostgresQueryable;
export class Timed extends NodePostgresQueryable {
  constructor(pool: Pool, clock: Clock) {
    super(pool, clock);
  }
}
`,
    ],
    [
      'apps/api/src/own.ts',
      `import type { PostgresRow } from '@zukhruf/sql/pg';
import { NodePostgresQueryable } from './queryable.ts';

export const source = new NodePostgresQueryable(pool);
`,
    ],
    [
      'apps/api/dist/database.ts',
      `import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export const source = new NodePostgresQueryable(pool);
`,
    ],
  ]);
  for (const [path, content] of files) tree.write(path, content);

  const { nextSteps } = await addClockToNodePostgresQueryable(tree);

  for (const [path, content] of files)
    assert.equal(tree.read(path, 'utf8'), content);
  assert.deepEqual(nextSteps, []);
});

test('the data source that move-mutex-database-stores-to-database writes in an app gets its clock', async () => {
  const tree = workspace();
  const path = 'apps/api/src/locks.ts';
  tree.write(
    path,
    `import { PostgresStore } from '@zukhruf/mutex/postgres';

export const store = await PostgresStore.open({ connect: () => pool.connect(), heartbeatInterval: 5_000, clock: globalThis });
`,
  );
  await moveMutexDatabaseStoresToDatabase(tree);

  const { nextSteps } = await addClockToNodePostgresQueryable(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { PostgresStore } from '@zukhruf/mutex/postgres';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export const store = new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), { schema: 'public' }), { heartbeatInterval: 5_000, clock: globalThis });
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:5 passes globalThis to new NodePostgresQueryable(…) as its clock`,
  ]);
});
