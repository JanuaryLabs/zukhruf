import assert from 'node:assert/strict';

import { type Tree, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import moveSqliteQueueAndNotifyToDatabase from './move-sqlite-queue-and-notify-to-database.ts';

const prefix = 'move-sqlite-queue-and-notify-to-database:';

const dropNotifyVersion = `${prefix} a SQLite file that @zukhruf/sqlite-notify or @zukhruf/sqlite-queue 0.8.x made holds the table zukhruf_notify_version, which the notifications of this release refuse with SchemaDriftError (sqlite-notify ADR 0017): each listen or notify on it, and a queue's send to a notify queue, throws, and a queue's start with useListenNotify warns listen_notify_unavailable and polls; run DROP TABLE zukhruf_notify_version once on each such file, or delete the file, which loses the jobs that still wait in it, by hand.`;

const journal = "{ journal: new WriteAheadLog({ synchronous: 'full' }) }";

function queuePathStep(path: string): string {
  return `open the file with const connection = open(${path}, ${journal}) of '@zukhruf/sqlite-open', run connection.exec('PRAGMA busy_timeout = 0'), build new SqliteJobQueue(new SqliteDatabase(connection), { … }) with SqliteDatabase of '@zukhruf/database/sqlite', and close the connection after the queue stops`;
}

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

void test.each(
  [
    {
      store: 'SqliteJobQueue',
      module: '@zukhruf/sqlite-queue',
      call: "SqliteJobQueue.install(database, { rows: 'keep' })",
      provisions: 'new SqliteJobQueue makes its tables at its first call',
    },
    {
      store: 'Notifications',
      module: '@zukhruf/sqlite-notify',
      call: "Notifications.install(database, { rows: 'replace' })",
      provisions:
        'new Notifications makes its tables at its first listen or notify',
    },
  ],
  ({ store, module, call, provisions }) =>
    test(`a statement of ${store}.install goes, with the import that nothing else reads, and no package.json changes`, async () => {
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
    }),
);

test("the pool's Store.open: the block of using database = open(…) that only the install read goes with the imports of open and SqliteJobQueue, and await NotificationsThread.create becomes new NotificationsThread", async () => {
  const tree = sqliteTree();
  const path = 'packages/pool/src/store.ts';
  tree.write(
    path,
    `import { mkdir } from 'node:fs/promises';

import { NotificationsThread } from '@zukhruf/sqlite-notify/thread';
import { open } from '@zukhruf/sqlite-open';
import {
  SqliteJobQueue,
  type SqliteJobQueueOptions,
} from '@zukhruf/sqlite-queue';
import { SqliteJobQueueThread } from '@zukhruf/sqlite-queue/thread';

type BossClock = NonNullable<SqliteJobQueueOptions['clock']>;

export async function openStore(file: StoreFile, clock: BossClock) {
  await mkdir(file.folder, { recursive: true });
  {
    using database = open(file.path);
    SqliteJobQueue.install(database, { rows: 'keep' });
  }
  const queue = new SqliteJobQueueThread({ path: file.path, schedule: false });
  const notifications = await NotificationsThread.create({
    path: file.path,
    clock,
  });
  return { queue, notifications };
}
`,
  );

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { mkdir } from 'node:fs/promises';

import { NotificationsThread } from '@zukhruf/sqlite-notify/thread';
import { type SqliteJobQueueOptions } from '@zukhruf/sqlite-queue';
import { SqliteJobQueueThread } from '@zukhruf/sqlite-queue/thread';

type BossClock = NonNullable<SqliteJobQueueOptions['clock']>;

export async function openStore(file: StoreFile, clock: BossClock) {
  await mkdir(file.folder, { recursive: true });
  const queue = new SqliteJobQueueThread({ path: file.path, schedule: false });
  const notifications = new NotificationsThread({
    path: file.path,
    clock,
  });
  return { queue, notifications };
}
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:17 drops SqliteJobQueue.install(…): new SqliteJobQueue makes its tables at its first call`,
    `${prefix} ${path}:15 drops the block of using database = open(…), which only the install read`,
    `${prefix} ${path}:20 await NotificationsThread.create(…) becomes new NotificationsThread(…)`,
    dropNotifyVersion,
  ]);
});

test('a block whose connection serves more than the install keeps its open, and only the install goes', async () => {
  const tree = sqliteTree();
  const path = 'apps/api/src/setup.ts';
  tree.write(
    path,
    `import { open } from '@zukhruf/sqlite-open';
import { SqliteJobQueue } from '@zukhruf/sqlite-queue';

{
  using database = open(path);
  SqliteJobQueue.install(database, { rows: 'keep' });
  database.exec('CREATE TABLE IF NOT EXISTS audit (id INTEGER)');
}
`,
  );

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { open } from '@zukhruf/sqlite-open';

{
  using database = open(path);
  database.exec('CREATE TABLE IF NOT EXISTS audit (id INTEGER)');
}
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:6 drops SqliteJobQueue.install(…): new SqliteJobQueue makes its tables at its first call`,
    dropNotifyVersion,
  ]);
});

void test.each(
  [
    {
      title:
        'new SqliteJobQueue({ database, … }) takes new SqliteDatabase(database) and the rest of its options',
      imported: "import { SqliteJobQueue } from '@zukhruf/sqlite-queue';",
      before:
        'new SqliteJobQueue({ database: connection, useListenNotify: true, schedule: false })',
      after:
        'new SqliteJobQueue(new SqliteDatabase(connection), { useListenNotify: true, schedule: false })',
      logged:
        'new SqliteJobQueue({ database: connection, … }) becomes new SqliteJobQueue(new SqliteDatabase(connection), { … })',
    },
    {
      title:
        'new SqliteJobQueue({ database, ...settings }) takes new SqliteDatabase(database) and keeps the spread of its settings in its place',
      imported: "import { SqliteJobQueue } from '@zukhruf/sqlite-queue';",
      before:
        'new SqliteJobQueue({ schedule: false, database: connection, ...settings })',
      after:
        'new SqliteJobQueue(new SqliteDatabase(connection), { schedule: false, ...settings })',
      logged:
        'new SqliteJobQueue({ database: connection, … }) becomes new SqliteJobQueue(new SqliteDatabase(connection), { … })',
    },
    {
      title:
        'new SqliteJobQueue({ database }) with no other option takes new SqliteDatabase(database) alone',
      imported: "import { SqliteJobQueue } from '@zukhruf/sqlite-queue';",
      before: 'new SqliteJobQueue({ database: this.connection })',
      after: 'new SqliteJobQueue(new SqliteDatabase(this.connection))',
      logged:
        'new SqliteJobQueue({ database: this.connection, … }) becomes new SqliteJobQueue(new SqliteDatabase(this.connection))',
    },
    {
      title:
        'new Notifications({ database, clock }) takes new SqliteDatabase(database) and its clock',
      imported: "import { Notifications } from '@zukhruf/sqlite-notify';",
      before: 'new Notifications({ database, clock: globalThis })',
      after:
        'new Notifications(new SqliteDatabase(database), { clock: globalThis })',
      logged:
        'new Notifications({ database: database, … }) becomes new Notifications(new SqliteDatabase(database), { … })',
    },
  ],
  ({ title, imported, before, after, logged }) =>
    test(`${title}, and the package.json gets @zukhruf/database at the range of @zukhruf/sqlite-queue`, async () => {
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
    }),
);

test('new Notifications({ path, … }) takes a SqliteDatabase over open(path) with synchronous FULL, the close it now needs is named in a next step, and the nearest package.json that declares @zukhruf/sqlite-notify gets @zukhruf/database and @zukhruf/sqlite-open at that range, in that section', async () => {
  const tree = sqliteTree();
  writeJson(tree, 'libs/chat/package.json', {
    name: '@acme/chat',
    devDependencies: { '@zukhruf/sqlite-notify': '~0.8.69' },
  });
  const path = 'libs/chat/src/listener.test.ts';
  tree.write(
    path,
    `import { Notifications } from '@zukhruf/sqlite-notify';

await using listener = new Notifications({ path, clock: globalThis });
`,
  );

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { Notifications } from '@zukhruf/sqlite-notify';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open, WriteAheadLog } from '@zukhruf/sqlite-open';

await using listener = new Notifications(new SqliteDatabase(open(path, { journal: new WriteAheadLog({ synchronous: 'full' }) })), { clock: globalThis });
`,
  );
  assert.deepEqual(readManifest(tree, 'libs/chat/package.json'), {
    name: '@acme/chat',
    devDependencies: {
      '@zukhruf/database': '~0.8.69',
      '@zukhruf/sqlite-notify': '~0.8.69',
      '@zukhruf/sqlite-open': '~0.8.69',
    },
  });
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:3 new Notifications({ path: path, … }) becomes new Notifications(new SqliteDatabase(open(path, ${journal})), { … })`,
    `${prefix} ${path}:3 opens path for Notifications, which no longer closes the connection; keep the connection in a using declaration, or close it after the notifications are disposed, by hand.`,
    `${prefix} libs/chat/package.json gets @zukhruf/database ~0.8.69 in devDependencies, the range of its @zukhruf/sqlite-notify; run npm install`,
    `${prefix} libs/chat/package.json gets @zukhruf/sqlite-open ~0.8.69 in devDependencies, the range of its @zukhruf/sqlite-notify; run npm install`,
    dropNotifyVersion,
  ]);
});

test('SqliteJobQueueSettings becomes SqliteJobQueueOptions, in its import too', async () => {
  const tree = sqliteTree();
  const path = 'apps/api/src/settings.ts';
  tree.write(
    path,
    `import type { SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

export interface QueueSettings extends SqliteJobQueueSettings {
  name: string;
}
export const defaults: Partial<SqliteJobQueueSettings> = { schedule: false };
`,
  );

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { SqliteJobQueueOptions } from '@zukhruf/sqlite-queue';

export interface QueueSettings extends SqliteJobQueueOptions {
  name: string;
}
export const defaults: Partial<SqliteJobQueueOptions> = { schedule: false };
`,
  );
  assert.deepEqual(nextSteps, [
    ...[3, 6].map(
      (line) =>
        `${prefix} ${path}:${line} SqliteJobQueueSettings becomes SqliteJobQueueOptions`,
    ),
    dropNotifyVersion,
  ]);
});

test('SqliteJobQueueSettings in the options of a queue becomes SqliteJobQueueOptions, and the queue takes new SqliteDatabase(database)', async () => {
  const tree = sqliteTree();
  const path = 'apps/api/src/queue.ts';
  tree.write(
    path,
    `import { SqliteJobQueue, type SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

export const queue = new SqliteJobQueue({ database: connection, ...(settings as SqliteJobQueueSettings) });
`,
  );

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { SqliteJobQueue, type SqliteJobQueueOptions } from '@zukhruf/sqlite-queue';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export const queue = new SqliteJobQueue(new SqliteDatabase(connection), { ...(settings as SqliteJobQueueOptions) });
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:3 SqliteJobQueueSettings becomes SqliteJobQueueOptions`,
    `${prefix} ${path}:3 new SqliteJobQueue({ database: connection, … }) becomes new SqliteJobQueue(new SqliteDatabase(connection), { … })`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/sqlite-queue; run npm install`,
    dropNotifyVersion,
  ]);
});

void test.each(
  [
    {
      title: 'a re-export keeps the name that the file exports',
      before:
        "export type { SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';",
      after:
        "export type { SqliteJobQueueOptions as SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';",
      line: 1,
    },
    {
      title: 'an import that the file exports keeps the name of the export',
      before: `import type { SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

export type { SqliteJobQueueSettings };`,
      after: `import type { SqliteJobQueueOptions } from '@zukhruf/sqlite-queue';

export type { SqliteJobQueueOptions as SqliteJobQueueSettings };`,
      line: 3,
    },
    {
      title: 'an import under another name keeps that name',
      before: `import type { SqliteJobQueueSettings as Settings } from '@zukhruf/sqlite-queue';

export declare const settings: Settings;`,
      after: `import type { SqliteJobQueueOptions as Settings } from '@zukhruf/sqlite-queue';

export declare const settings: Settings;`,
      line: 1,
    },
    {
      title:
        'an import in a file that has a SqliteJobQueueOptions keeps the old name in the file',
      before: `import type { SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

export interface SqliteJobQueueOptions extends SqliteJobQueueSettings {}`,
      after: `import type { SqliteJobQueueOptions as SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

export interface SqliteJobQueueOptions extends SqliteJobQueueSettings {}`,
      line: 1,
    },
  ],
  ({ title, before, after, line }) =>
    test(`where SqliteJobQueueSettings becomes SqliteJobQueueOptions, ${title}, and a second run changes nothing`, async () => {
      const tree = sqliteTree();
      const path = 'apps/api/src/settings.ts';
      tree.write(path, `${before}\n`);

      const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);
      const once = tree.read(path, 'utf8');
      const { nextSteps: again } =
        await moveSqliteQueueAndNotifyToDatabase(tree);

      assert.equal(once, `${after}\n`);
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:${line} SqliteJobQueueSettings becomes SqliteJobQueueOptions`,
        dropNotifyVersion,
      ]);
      assert.equal(tree.read(path, 'utf8'), once);
      assert.deepEqual(again, []);
    }),
);

void test.each(
  [
    {
      title: 'not awaited, returned from an arrow function',
      before:
        'export const start = () => NotificationsThread.create({ path, clock });',
      after:
        'export const start = () => new NotificationsThread({ path, clock });',
      logged:
        'NotificationsThread.create(…) becomes new NotificationsThread(…)',
      warned: [],
    },
    {
      title: 'awaited in a try, whose catch a failed spawn no longer reaches',
      before: `try {
  notifications = await NotificationsThread.create({ path, clock });
} catch (error) {
  report(error);
}`,
      after: `try {
  notifications = new NotificationsThread({ path, clock });
} catch (error) {
  report(error);
}`,
      logged:
        'await NotificationsThread.create(…) becomes new NotificationsThread(…)',
      warned: [4],
    },
    {
      title:
        'in a promise chain with a .catch, which a failed spawn no longer reaches',
      before:
        'void Promise.resolve().then(() => NotificationsThread.create({ path, clock })).catch(report);',
      after:
        'void Promise.resolve().then(() => new NotificationsThread({ path, clock })).catch(report);',
      logged:
        'NotificationsThread.create(…) becomes new NotificationsThread(…)',
      warned: [3],
    },
  ],
  ({ title, before, after, logged, warned }) =>
    test(`NotificationsThread.create ${title}, becomes new NotificationsThread`, async () => {
      const tree = sqliteTree();
      const path = 'apps/api/src/notifications.ts';
      const imported =
        "import { NotificationsThread } from '@zukhruf/sqlite-notify/thread';";
      tree.write(path, `${imported}\n\n${before}\n`);

      const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

      assert.equal(tree.read(path, 'utf8'), `${imported}\n\n${after}\n`);
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:${warned[0] ?? 3} ${logged}`,
        ...warned.map(
          (line) =>
            `${prefix} ${path}:${line} builds NotificationsThread in a try or a .catch, which a failed spawn no longer reaches, since the first listen, unlisten or notify now spawns the thread and rejects; move what the catch does to that call by hand.`,
        ),
        dropNotifyVersion,
      ]);
    }),
);

const queueImport = "import { SqliteJobQueue } from '@zukhruf/sqlite-queue';";
const notifyImport = "import { Notifications } from '@zukhruf/sqlite-notify';";
const queueOptionsImport =
  "import type { SqliteJobQueueOptions } from '@zukhruf/sqlite-queue';";
const optionsStep =
  "pass new SqliteJobQueue a SqliteDatabase of '@zukhruf/database/sqlite' as its first argument, and the options without path and database";

void test.each(
  [
    {
      title: 'a queue that opens its path, in the options',
      imported: queueImport,
      code: "export const queue = new SqliteJobQueue({ path: 'jobs.sqlite', schedule: true });",
      line: 3,
      what: 'new SqliteJobQueue({ path, … }) opens its own file, and the queue now takes the database of its host, which opens and closes the file',
      step: queuePathStep("'jobs.sqlite'"),
    },
    {
      title: 'a queue that opens its path, as its argument',
      imported: queueImport,
      code: "export const queue = new SqliteJobQueue('jobs.sqlite');",
      line: 3,
      what: 'new SqliteJobQueue(path) opens its own file, and the queue now takes the database of its host, which opens and closes the file',
      step: queuePathStep("'jobs.sqlite'"),
    },
    {
      title: 'a queue built from a name this cannot read',
      imported: queueImport,
      code: 'export const queue = new SqliteJobQueue(options);',
      line: 3,
      what: 'new SqliteJobQueue(…) takes a path or options that this cannot read',
      step: `build new SqliteJobQueue(new SqliteDatabase(<its database>), { … }) with SqliteDatabase of '@zukhruf/database/sqlite', or ${queuePathStep('<its path>')} when it is a path`,
    },
    {
      title:
        'a queue built from a name that only another function of the file declares as a SqliteDatabase',
      imported: `import { SqliteDatabase } from '@zukhruf/database/sqlite';\n${queueImport}`,
      code: 'function wrap(database: SqliteDatabase): SqliteDatabase {\n  return database;\n}\nexport function queueOf(database: { schedule: boolean }) {\n  return new SqliteJobQueue(database);\n}',
      line: 8,
      what: 'new SqliteJobQueue(…) takes a path or options that this cannot read',
      step: `build new SqliteJobQueue(new SqliteDatabase(<its database>), { … }) with SqliteDatabase of '@zukhruf/database/sqlite', or ${queuePathStep('<its path>')} when it is a path`,
    },
    {
      title: "an install with rows: 'replace'",
      imported: queueImport,
      code: "SqliteJobQueue.install(database, { rows: 'replace' });",
      line: 3,
      what: "SqliteJobQueue.install(…) passes rows: 'replace', and the queue now keeps the rows of its tables",
      step: "delete the install, since new SqliteJobQueue makes its tables at its first call, and delete the queue's file where the jobs must go",
    },
    {
      title: 'an install in the function that database.transaction takes',
      imported: queueImport,
      code: `database.transaction(() => {
  SqliteJobQueue.install(database.connection, { rows: 'keep' });
});`,
      line: 4,
      what: "SqliteJobQueue.install(…) runs in a transaction of the host, which the queue's tables no longer join, since its first call makes them",
      step: 'delete the install, and make the first call of the queue after the transaction ends',
    },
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
    {
      title: 'an install with an argument that runs a call',
      imported: notifyImport,
      code: "Notifications.install(open(path), { rows: 'keep' });",
      line: 3,
      what: 'Notifications.install(…) takes an argument that runs a call or an await',
      step: 'delete the install, since new Notifications makes its tables at its first listen or notify, and keep what the argument does',
    },
    {
      title: 'an install that is not a statement',
      imported: queueImport,
      code: "const installed = SqliteJobQueue.install(database, { rows: 'keep' });",
      line: 3,
      what: 'SqliteJobQueue.install(…) is not a statement of its own',
      step: 'delete the call, since new SqliteJobQueue makes its tables at its first call',
    },
    {
      title: 'an install read but not called',
      imported: queueImport,
      code: 'const install = SqliteJobQueue.install;',
      line: 3,
      what: 'reads SqliteJobQueue.install, which @zukhruf/sqlite-queue no longer has',
      step: 'drop it, since new SqliteJobQueue makes its tables at its first call',
    },
    {
      title: 'a create whose promise .then reads',
      imported:
        "import { NotificationsThread } from '@zukhruf/sqlite-notify/thread';",
      code: 'void NotificationsThread.create({ path, clock }).then(listen);',
      line: 3,
      what: 'NotificationsThread.create(…) is read with .then, and new NotificationsThread returns no promise',
      step: 'build new NotificationsThread(…), and move what .then does to its first listen, unlisten or notify, which a failed spawn now rejects',
    },
    {
      title: 'a read of path of SqliteJobQueueOptions',
      imported: queueOptionsImport,
      code: "type QueuePath = SqliteJobQueueOptions['path'];",
      line: 3,
      what: 'reads path or database of SqliteJobQueueOptions, which no longer has them',
      step: optionsStep,
    },
    {
      title: 'a type argument beside SqliteJobQueueOptions that names database',
      imported: queueOptionsImport,
      code: "type Settings = Omit<SqliteJobQueueOptions, 'database'>;",
      line: 3,
      what: 'reads path or database of SqliteJobQueueOptions, which no longer has them',
      step: optionsStep,
    },
    {
      title: 'an object of SqliteJobQueueOptions with a path',
      imported: queueOptionsImport,
      code: 'const options: SqliteJobQueueOptions = { path: file, schedule: false };',
      line: 3,
      what: 'reads path or database of SqliteJobQueueOptions, which no longer has them',
      step: optionsStep,
    },
    {
      title: 'Notifications built from options that are no object literal',
      imported: notifyImport,
      code: 'export const notifications = new Notifications(options);',
      line: 3,
      what: 'new Notifications(…) takes options that are not an object literal',
      step: `build new Notifications(new SqliteDatabase(<its database, or open(<its path>, ${journal})>), { clock, maxQueuedNotifications }) with SqliteDatabase of '@zukhruf/database/sqlite'`,
    },
    {
      title: 'Notifications built from a spread',
      imported: notifyImport,
      code: 'export const notifications = new Notifications({ ...options, clock });',
      line: 3,
      what: 'new Notifications({ … }) has a spread, a method or a computed key, which this cannot read',
      step: `build new Notifications(new SqliteDatabase(<its database, or open(<its path>, ${journal})>), { … }) with SqliteDatabase of '@zukhruf/database/sqlite'`,
    },
    {
      title: 'a use of FileOptions',
      imported: "import type { FileOptions } from '@zukhruf/sqlite-notify';",
      code: 'declare const options: FileOptions;',
      line: 3,
      what: 'uses FileOptions, which @zukhruf/sqlite-notify no longer exports',
      step: `type the options of a thread as ConstructorParameters<typeof NotificationsThread>[0], and give a Notifications new SqliteDatabase(open(<its path>, ${journal})) of '@zukhruf/database/sqlite' and '@zukhruf/sqlite-open'`,
    },
    {
      title: 'a use of ConnectionOptions',
      imported:
        "import type { ConnectionOptions } from '@zukhruf/sqlite-notify';",
      code: 'declare const options: ConnectionOptions;',
      line: 3,
      what: 'uses ConnectionOptions, which @zukhruf/sqlite-notify no longer exports',
      step: "type the options as ConstructorParameters<typeof Notifications>[1], and pass new SqliteDatabase(<its database>) of '@zukhruf/database/sqlite' as the first argument",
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

void test.each(
  [
    {
      title: 'its own import',
      before: `import type { SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

type Settings = Omit<SqliteJobQueueSettings, 'path'>;`,
      after: `import type { SqliteJobQueueOptions } from '@zukhruf/sqlite-queue';

type Settings = Omit<SqliteJobQueueOptions, 'path'>;`,
      renamed: 3,
      stays: [],
    },
    {
      title: 'an import under another name',
      before: `import type { SqliteJobQueueSettings as Named } from '@zukhruf/sqlite-queue';

type Settings = Omit<Named, 'path'>;`,
      after: `import type { SqliteJobQueueOptions as Named } from '@zukhruf/sqlite-queue';

type Settings = Omit<Named, 'path'>;`,
      renamed: 1,
      stays: [],
    },
    {
      title:
        'an import beside the SqliteJobQueueOptions of the host, whose read of path does',
      before: `import type { SqliteJobQueueOptions, SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

type Settings = Omit<SqliteJobQueueSettings, 'path'>;
type Options = Omit<SqliteJobQueueOptions, 'path'>;`,
      after: `import type { SqliteJobQueueOptions, SqliteJobQueueOptions as SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

type Settings = Omit<SqliteJobQueueSettings, 'path'>;
type Options = Omit<SqliteJobQueueOptions, 'path'>;`,
      renamed: 1,
      stays: [4],
    },
  ],
  ({ title, before, after, renamed, stays }) =>
    test(`a type argument that names path beside SqliteJobQueueSettings gives no step for a read of path, through ${title}`, async () => {
      const tree = sqliteTree();
      const path = 'apps/api/src/settings.ts';
      tree.write(path, `${before}\n`);

      const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

      assert.equal(tree.read(path, 'utf8'), `${after}\n`);
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:${renamed} SqliteJobQueueSettings becomes SqliteJobQueueOptions`,
        ...stays.map(
          (line) =>
            `${prefix} ${path}:${line} reads path or database of SqliteJobQueueOptions, which no longer has them, so it stays; ${optionsStep} by hand.`,
        ),
        dropNotifyVersion,
      ]);
    }),
);

const renamed =
  'SqliteJobQueueOptions in place of SqliteJobQueueSettings by hand.';
const namespaceStep =
  "imports '@zukhruf/sqlite-queue' as a namespace, whose install, create and options this cannot follow, so it stays; build each store over a SqliteDatabase by hand.";
const importStep =
  "loads '@zukhruf/sqlite-queue' with import(), whose install, create and options this cannot follow, so it stays; build each store over a SqliteDatabase by hand.";
const passedOnStep = `exports or passes on the whole of '@zukhruf/sqlite-queue', so it stays; where the code that takes it reads an old name, read ${renamed}`;

void test.each(
  [
    {
      title: 'an export * of the queue',
      path: 'apps/api/src/index.ts',
      code: "export * from '@zukhruf/sqlite-queue';",
      steps: [
        `1 re-exports every name of '@zukhruf/sqlite-queue', which no longer exports SqliteJobQueueSettings, so it stays; where a module takes an old name from this file, take ${renamed}`,
      ],
    },
    {
      title: 'a require() of the queue',
      path: 'apps/api/src/index.ts',
      code: `const queue = require('@zukhruf/sqlite-queue');
export type Settings = queue.SqliteJobQueueSettings;`,
      steps: [
        `1 loads '@zukhruf/sqlite-queue' with a require() that the rename cannot follow, so it stays; where an old name is read from its value, read ${renamed}`,
      ],
    },
    {
      title: 'code in a string that imports SqliteJobQueueSettings',
      path: 'apps/api/src/index.ts',
      code: `export const code = "import type { SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';";`,
      steps: [
        `1 has a text or a comment that names '@zukhruf/sqlite-queue' with SqliteJobQueueSettings, so it stays; where it means an export of the module, write ${renamed}`,
      ],
    },
    {
      title: 'the name of the queue as a string',
      path: 'apps/api/src/index.ts',
      code: `mock.module('@zukhruf/sqlite-queue', () => ({ SqliteJobQueueSettings: {} }));`,
      steps: [
        `1 names '@zukhruf/sqlite-queue' in a string, so it stays; where the code around it has an old name, write ${renamed}`,
      ],
    },
    {
      title: 'a cast of a namespace of the queue',
      path: 'apps/api/src/index.ts',
      code: `import * as queue from '@zukhruf/sqlite-queue';
export const settings = (queue as any).SqliteJobQueueSettings;`,
      steps: [
        `2 reads '@zukhruf/sqlite-queue' through a cast, which hides its names from the rename, so it stays; where an old name is read through it, read ${renamed}`,
        `1 ${namespaceStep}`,
      ],
    },
    {
      title: 'a read of a namespace of the queue by a computed key',
      path: 'apps/api/src/index.ts',
      code: `import * as queue from '@zukhruf/sqlite-queue';
const key = 'SqliteJobQueueSettings';
export const settings = queue[key];`,
      steps: [
        `3 reads '@zukhruf/sqlite-queue' by a key that is no plain name, so it stays; where the key is an old name, read ${renamed}`,
        `1 ${namespaceStep}`,
      ],
    },
    {
      title: 'an export of a namespace of the queue',
      path: 'apps/api/src/index.ts',
      code: `import * as queue from '@zukhruf/sqlite-queue';
export { queue };`,
      steps: [`2 ${passedOnStep}`, `1 ${namespaceStep}`],
    },
    {
      title: 'a declaration of the module of the queue',
      path: 'apps/api/src/queue.d.ts',
      code: `declare module '@zukhruf/sqlite-queue' {
  interface SqliteJobQueueSettings {}
}`,
      steps: [
        `1 has a declare module of '@zukhruf/sqlite-queue', or an import or a re-export of it inside a block, so it stays; where an old name is in it, write ${renamed}`,
      ],
    },
    {
      title: 'a reference to the types of the queue',
      path: 'apps/api/src/queue.d.ts',
      code: '/// <reference types="@zukhruf/sqlite-queue" />',
      steps: [
        `1 loads the types of '@zukhruf/sqlite-queue' with a reference directive, so it stays; where an old name is read through them, read ${renamed}`,
      ],
    },
    {
      title:
        'an export of an import() of the queue, whose own step names it once,',
      path: 'apps/api/src/index.ts',
      code: "export const queue = await import('@zukhruf/sqlite-queue');",
      steps: [`1 ${importStep}`],
    },
    {
      title:
        'an export of an import() of the queue in a JavaScript file, whose other rewrites do not run,',
      path: 'apps/api/src/index.js',
      code: "export const queue = await import('@zukhruf/sqlite-queue');",
      steps: [`1 ${passedOnStep}`],
    },
  ],
  ({ title, path, code, steps }) =>
    test(`${title} stays, named in a next step, since SqliteJobQueueSettings can be read there`, async () => {
      const tree = sqliteTree();
      tree.write(path, `${code}\n`);

      const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

      assert.equal(tree.read(path, 'utf8'), `${code}\n`);
      assert.deepEqual(
        nextSteps,
        steps.map((step) => `${prefix} ${path}:${step}`),
      );
    }),
);

test('the next steps of a file stand together, the renames of SqliteJobQueueSettings first', async () => {
  const tree = sqliteTree();
  const paths = ['apps/api/src/a.ts', 'apps/api/src/b.ts'];
  for (const path of paths)
    tree.write(
      path,
      `import { SqliteJobQueue, type SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';

SqliteJobQueue.install(database, { rows: 'keep' });
export declare const settings: SqliteJobQueueSettings;
`,
    );

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.deepEqual(nextSteps, [
    ...paths.flatMap((path) => [
      `${prefix} ${path}:4 SqliteJobQueueSettings becomes SqliteJobQueueOptions`,
      `${prefix} ${path}:3 drops SqliteJobQueue.install(…): new SqliteJobQueue makes its tables at its first call`,
    ]),
    dropNotifyVersion,
  ]);
});

test('a file that wraps one connection in two SqliteDatabases is named in a next step at each rewrite, since one connection takes one SqliteDatabase', async () => {
  const tree = sqliteTree();
  const path = 'apps/api/src/store.ts';
  tree.write(
    path,
    `import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { Notifications } from '@zukhruf/sqlite-notify';
import { SqliteJobQueue } from '@zukhruf/sqlite-queue';

export const jobs = new SqliteJobQueue({ database: connection });
export const notifications = new Notifications({ database: connection, clock: globalThis });
export const other = new SqliteDatabase(replica);
`,
  );

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { Notifications } from '@zukhruf/sqlite-notify';
import { SqliteJobQueue } from '@zukhruf/sqlite-queue';

export const jobs = new SqliteJobQueue(new SqliteDatabase(connection));
export const notifications = new Notifications(new SqliteDatabase(connection), { clock: globalThis });
export const other = new SqliteDatabase(replica);
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:5 new SqliteJobQueue({ database: connection, … }) becomes new SqliteJobQueue(new SqliteDatabase(connection))`,
    `${prefix} ${path}:6 new Notifications({ database: connection, … }) becomes new Notifications(new SqliteDatabase(connection), { … })`,
    ...[5, 6].map(
      (line) =>
        `${prefix} ${path}:${line} wraps connection in a SqliteDatabase, which this file does 2 times; one connection takes one SqliteDatabase, so build it once and pass that one to each use by hand.`,
    ),
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/sqlite-queue; run npm install`,
    dropNotifyVersion,
  ]);
});

test('a namespace import, an import() and an export of a removed type of notify stay, named in a next step, since this cannot follow what they read', async () => {
  const tree = sqliteTree();
  const path = 'apps/api/src/index.ts';
  const before = `import * as queues from '@zukhruf/sqlite-queue';

const notify = await import('@zukhruf/sqlite-notify/thread');
export { type FileOptions, Notifications } from '@zukhruf/sqlite-notify';
`;
  tree.write(path, before);

  const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:1 imports '@zukhruf/sqlite-queue' as a namespace, whose install, create and options this cannot follow, so it stays; build each store over a SqliteDatabase by hand.`,
    `${prefix} ${path}:3 loads '@zukhruf/sqlite-notify/thread' with import(), whose install, create and options this cannot follow, so it stays; build each store over a SqliteDatabase by hand.`,
    `${prefix} ${path}:4 exports FileOptions, which @zukhruf/sqlite-notify no longer exports, so it stays; drop it, and type the options of a thread as ConstructorParameters<typeof NotificationsThread>[0], and give a Notifications new SqliteDatabase(open(<its path>, ${journal})) of '@zukhruf/database/sqlite' and '@zukhruf/sqlite-open' in the files that import it, by hand.`,
  ]);
});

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

void test.each(
  [
    {
      title: 'a const built with new SqliteDatabase',
      code: 'const database = new SqliteDatabase(connection);\nexport const queue = new SqliteJobQueue(database);',
    },
    {
      title: 'a parameter typed SqliteDatabase',
      code: 'export function queueOver(database: SqliteDatabase): SqliteJobQueue {\n  return new SqliteJobQueue(database);\n}',
    },
  ],
  ({ title, code }) =>
    test(`new SqliteJobQueue(database) over ${title} is the new form, so it changes nothing and gives no next step`, async () => {
      const tree = sqliteTree();
      const path = 'apps/api/src/queue.ts';
      const text = `import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { SqliteJobQueue } from '@zukhruf/sqlite-queue';

${code}
`;
      tree.write(path, text);

      const { nextSteps } = await moveSqliteQueueAndNotifyToDatabase(tree);

      assert.equal(tree.read(path, 'utf8'), text);
      assert.deepEqual(nextSteps, []);
    }),
);
