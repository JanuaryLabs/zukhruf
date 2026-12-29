import assert from 'node:assert/strict';

import { type Tree, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import moveSqliteQueueAndNotifyToDatabase from './move-sqlite-queue-and-notify-to-database.ts';

const prefix = 'move-sqlite-queue-and-notify-to-database:';

const dropNotifyVersion = `${prefix} a SQLite file that @zukhruf/sqlite-notify or @zukhruf/sqlite-queue 0.8.x made holds the table zukhruf_notify_version, which the notifications of this release refuse with SchemaDriftError (sqlite-notify ADR 0017): each listen or notify on it, and a queue's send to a notify queue, throws, and a queue's start with useListenNotify warns listen_notify_unavailable and polls; run DROP TABLE zukhruf_notify_version once on each such file, or delete the file, which loses the jobs that still wait in it, by hand.`;

/** A workspace whose root package.json declares @zukhruf/sqlite-queue and @zukhruf/sqlite-notify. */
function sqliteTree(): Tree {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    dependencies: {
      '@zukhruf/sqlite-notify': '^0.8.69',
      '@zukhruf/sqlite-queue': '^0.8.70',
    },
  });
  return tree;
}

test('a statement of SqliteJobQueue.install goes, with the import that nothing else reads, and no package.json changes', async () => {
  const store = 'SqliteJobQueue';
  const module = '@zukhruf/sqlite-queue';
  const call = "SqliteJobQueue.install(database, { rows: 'keep' })";
  const provisions = 'new SqliteJobQueue makes its tables at its first call';
  const tree = sqliteTree();
  const path = 'apps/api/src/setup.ts';
  tree.write(
    path,
    `import { ${store} } from '${module}';
import { open } from '@zukhruf/sqlite-open';

using database = open(path);
${call};
database.exec('VACUUM');
`,
  );

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { open } from '@zukhruf/sqlite-open';

using database = open(path);
database.exec('VACUUM');
`,
  );
  assert.deepEqual(readManifest(tree, 'package.json'), {
    name: '@acme/source',
    dependencies: {
      '@zukhruf/sqlite-notify': '^0.8.69',
      '@zukhruf/sqlite-queue': '^0.8.70',
    },
  });
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:5 drops ${store}.install(…): ${provisions}`,
    dropNotifyVersion,
  ]);
});

test('new SqliteJobQueue({ database }) with no other option takes new SqliteDatabase(database) alone, and the package.json gets @zukhruf/database at the range of @zukhruf/sqlite-queue', async () => {
  const imported = "import { SqliteJobQueue } from '@zukhruf/sqlite-queue';";
  const before = 'new SqliteJobQueue({ database: this.connection })';
  const after = 'new SqliteJobQueue(new SqliteDatabase(this.connection))';
  const logged =
    'new SqliteJobQueue({ database: this.connection, … }) becomes new SqliteJobQueue(new SqliteDatabase(this.connection))';
  const tree = sqliteTree();
  const path = 'apps/api/src/queue.ts';
  tree.write(path, `${imported}\n\nexport const store = ${before};\n`);

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `${imported}
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export const store = ${after};
`,
  );
  assert.deepEqual(readManifest(tree, 'package.json'), {
    name: '@acme/source',
    dependencies: {
      '@zukhruf/database': '^0.8.70',
      '@zukhruf/sqlite-notify': '^0.8.69',
      '@zukhruf/sqlite-queue': '^0.8.70',
    },
  });
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:3 ${logged}`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/sqlite-queue; run npm install`,
    dropNotifyVersion,
  ]);
});

const queueImport = "import { SqliteJobQueue } from '@zukhruf/sqlite-queue';";
const notifyImport = "import { Notifications } from '@zukhruf/sqlite-notify';";

void test.each(
  [
    {
      title: "an install after an exec('BEGIN IMMEDIATE')",
      imported: queueImport,
      code: `connection.exec('BEGIN IMMEDIATE');
try {
  SqliteJobQueue.install(connection, { rows: 'keep' });
  connection.exec('COMMIT');
} catch (error) {
  connection.exec('ROLLBACK');
  throw error;
}`,
      line: 5,
      what: "SqliteJobQueue.install(…) runs in a transaction of the host, which the queue's tables no longer join, since its first call makes them",
      step: 'delete the install, and make the first call of the queue after the transaction ends',
    },
    {
      title: 'an install that is the body of an if',
      imported: notifyImport,
      code: "if (fresh) Notifications.install(database, { rows: 'keep' });",
      line: 3,
      what: 'Notifications.install(…) is the body of an if, a loop or a label',
      step: 'delete it, since new Notifications makes its tables at its first listen or notify',
    },
  ],
  ({ title, imported, code, line, what, step }) =>
    test(`${title} stays, named in a next step with its line and the step by hand`, async () => {
      const tree = sqliteTree();
      const path = 'apps/api/src/setup.ts';
      const before = `${imported}\n\n${code}\n`;
      tree.write(path, before);

      const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

      assert.equal(tree.read(path, 'utf8'), before);
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:${line} ${what}, so it stays; ${step} by hand.`,
      ]);
    }),
);

test('a second run changes nothing and gives no next step', async () => {
  const tree = sqliteTree();
  const path = 'apps/api/src/store.ts';
  tree.write(
    path,
    `import { Notifications } from '@zukhruf/sqlite-notify';
import { NotificationsThread } from '@zukhruf/sqlite-notify/thread';
import { open } from '@zukhruf/sqlite-open';
import { SqliteJobQueue, type SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

{
  using database = open(file);
  SqliteJobQueue.install(database, { rows: 'keep' });
  Notifications.install(database, { rows: 'keep' });
}
declare const settings: SqliteJobQueueSettings;
export const queue = new SqliteJobQueue({ database: connection, schedule: false });
export const listener = new Notifications({ path: file, clock: globalThis });
export const thread = await NotificationsThread.create({ path: file, clock: globalThis });
`,
  );
  const { nextSteps: first } = await moveSqliteQueueAndNotifyToDatabase(tree);
  const once = tree.read(path, 'utf8');
  assert.equal(first.length, 11);
  const manifest = readManifest(tree, 'package.json');

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(tree.read(path, 'utf8'), once);
  assert.deepEqual(readManifest(tree, 'package.json'), manifest);
  assert.deepEqual(nextSteps, []);
});

test('a declaration of the module of the queue stays, named in a next step, since SqliteJobQueueSettings can be read there', async () => {
  const tree = sqliteTree();
  const path = 'apps/api/src/queue.d.ts';
  const code = `declare module '@zukhruf/sqlite-queue' {
  interface SqliteJobQueueSettings {}
}
`;
  tree.write(path, code);

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(tree.read(path, 'utf8'), code);
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:1 has a declare module of '@zukhruf/sqlite-queue', or an import or a re-export of it inside a block, so it stays; where an old name is in it, write SqliteJobQueueOptions in place of SqliteJobQueueSettings by hand.`,
  ]);
});
