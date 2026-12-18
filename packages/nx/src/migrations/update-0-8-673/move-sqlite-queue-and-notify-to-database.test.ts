import assert from 'node:assert/strict';

import { type Tree, readJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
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

      const logs = await captureLogs(() =>
        moveSqliteQueueAndNotifyToDatabase(tree),
      );

      assert.equal(
        tree.read(path, 'utf8'),
        `import { open } from '@zukhruf/sqlite-open';

using database = open(path);
database.exec('VACUUM');
`,
      );
      assert.deepEqual(readJson(tree, 'package.json'), {
        name: '@acme/source',
        dependencies: {
          '@zukhruf/sqlite-notify': '^0.8.69',
          '@zukhruf/sqlite-queue': '^0.8.70',
        },
      });
      assert.deepEqual(
        logs.info.map(([message]) => message),
        [`${prefix} ${path}:5 drops ${store}.install(…): ${provisions}`],
      );
      assert.deepEqual(
        logs.warn.map(([message]) => message),
        [dropNotifyVersion],
      );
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

  const logs = await captureLogs(() =>
    moveSqliteQueueAndNotifyToDatabase(tree),
  );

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
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:17 drops SqliteJobQueue.install(…): new SqliteJobQueue makes its tables at its first call`,
      `${prefix} ${path}:15 drops the block of using database = open(…), which only the install read`,
      `${prefix} ${path}:20 await NotificationsThread.create(…) becomes new NotificationsThread(…)`,
    ],
  );
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [dropNotifyVersion],
  );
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

  const logs = await captureLogs(() =>
    moveSqliteQueueAndNotifyToDatabase(tree),
  );

  assert.equal(
    tree.read(path, 'utf8'),
    `import { open } from '@zukhruf/sqlite-open';

{
  using database = open(path);
  database.exec('CREATE TABLE IF NOT EXISTS audit (id INTEGER)');
}
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:6 drops SqliteJobQueue.install(…): new SqliteJobQueue makes its tables at its first call`,
    ],
  );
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

      const logs = await captureLogs(() =>
        moveSqliteQueueAndNotifyToDatabase(tree),
      );

      assert.equal(
        tree.read(path, 'utf8'),
        `${imported}
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export const store = ${after};
`,
      );
      assert.deepEqual(readJson(tree, 'package.json'), {
        name: '@acme/source',
        dependencies: {
          '@zukhruf/database': '^0.8.70',
          '@zukhruf/sqlite-notify': '^0.8.69',
          '@zukhruf/sqlite-queue': '^0.8.70',
        },
      });
      assert.deepEqual(
        logs.info.map(([message]) => message),
        [
          `${prefix} ${path}:3 ${logged}`,
          `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/sqlite-queue; run npm install`,
        ],
      );
      assert.deepEqual(
        logs.warn.map(([message]) => message),
        [dropNotifyVersion],
      );
    }),
);

test('new Notifications({ path, … }) takes a SqliteDatabase over open(path) with synchronous FULL, the close it now needs is logged, and the nearest package.json that declares @zukhruf/sqlite-notify gets @zukhruf/database and @zukhruf/sqlite-open at that range, in that section', async () => {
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

  const logs = await captureLogs(() =>
    moveSqliteQueueAndNotifyToDatabase(tree),
  );

  assert.equal(
    tree.read(path, 'utf8'),
    `import { Notifications } from '@zukhruf/sqlite-notify';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open, WriteAheadLog } from '@zukhruf/sqlite-open';

await using listener = new Notifications(new SqliteDatabase(open(path, { journal: new WriteAheadLog({ synchronous: 'full' }) })), { clock: globalThis });
`,
  );
  assert.deepEqual(readJson(tree, 'libs/chat/package.json'), {
    name: '@acme/chat',
    devDependencies: {
      '@zukhruf/database': '~0.8.69',
      '@zukhruf/sqlite-notify': '~0.8.69',
      '@zukhruf/sqlite-open': '~0.8.69',
    },
  });
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:3 new Notifications({ path: path, … }) becomes new Notifications(new SqliteDatabase(open(path, ${journal})), { … })`,
      `${prefix} libs/chat/package.json gets @zukhruf/database ~0.8.69 in devDependencies, the range of its @zukhruf/sqlite-notify; run npm install`,
      `${prefix} libs/chat/package.json gets @zukhruf/sqlite-open ~0.8.69 in devDependencies, the range of its @zukhruf/sqlite-notify; run npm install`,
    ],
  );
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:3 opens path for Notifications, which no longer closes the connection; keep the connection in a using declaration, or close it after the notifications are disposed, by hand.`,
      dropNotifyVersion,
    ],
  );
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

  const logs = await captureLogs(() =>
    moveSqliteQueueAndNotifyToDatabase(tree),
  );

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { SqliteJobQueueOptions } from '@zukhruf/sqlite-queue';

export interface QueueSettings extends SqliteJobQueueOptions {
  name: string;
}
export const defaults: Partial<SqliteJobQueueOptions> = { schedule: false };
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [3, 6].map(
      (line) =>
        `${prefix} ${path}:${line} SqliteJobQueueSettings becomes SqliteJobQueueOptions`,
    ),
  );
});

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

      const logs = await captureLogs(() =>
        moveSqliteQueueAndNotifyToDatabase(tree),
      );

      assert.equal(tree.read(path, 'utf8'), `${imported}\n\n${after}\n`);
      assert.deepEqual(
        logs.info.map(([message]) => message),
        [`${prefix} ${path}:${warned[0] ?? 3} ${logged}`],
      );
      assert.deepEqual(
        logs.warn.map(([message]) => message),
        [
          ...warned.map(
            (line) =>
              `${prefix} ${path}:${line} builds NotificationsThread in a try or a .catch, which a failed spawn no longer reaches, since the first listen, unlisten or notify now spawns the thread and rejects; move what the catch does to that call by hand.`,
          ),
          dropNotifyVersion,
        ],
      );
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
    test(`${title} stays, logged with its line and the step by hand`, async () => {
      const tree = sqliteTree();
      const path = 'apps/api/src/setup.ts';
      const before = `${imported}\n\n${code}\n`;
      tree.write(path, before);

      const logs = await captureLogs(() =>
        moveSqliteQueueAndNotifyToDatabase(tree),
      );

      assert.equal(tree.read(path, 'utf8'), before);
      assert.deepEqual(logs.info, []);
      assert.deepEqual(
        logs.warn.map(([message]) => message),
        [`${prefix} ${path}:${line} ${what}, so it stays; ${step} by hand.`],
      );
    }),
);

test('a file that wraps one connection in two SqliteDatabases is logged at each rewrite, since one connection takes one SqliteDatabase', async () => {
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

  const logs = await captureLogs(() =>
    moveSqliteQueueAndNotifyToDatabase(tree),
  );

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
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      ...[5, 6].map(
        (line) =>
          `${prefix} ${path}:${line} wraps connection in a SqliteDatabase, which this file does 2 times; one connection takes one SqliteDatabase, so build it once and pass that one to each use by hand.`,
      ),
      dropNotifyVersion,
    ],
  );
});

test('a namespace import, an import() and an export of a changed type of the queue or notify stay, logged, since this cannot follow what they read', async () => {
  const tree = sqliteTree();
  const path = 'apps/api/src/index.ts';
  const before = `import * as queues from '@zukhruf/sqlite-queue';

const notify = await import('@zukhruf/sqlite-notify/thread');
export { type FileOptions, Notifications } from '@zukhruf/sqlite-notify';
export type { SqliteJobQueueSettings } from '@zukhruf/sqlite-queue';
`;
  tree.write(path, before);

  const logs = await captureLogs(() =>
    moveSqliteQueueAndNotifyToDatabase(tree),
  );

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:1 imports '@zukhruf/sqlite-queue' as a namespace, whose install, create and options this cannot follow, so it stays; build each store over a SqliteDatabase by hand.`,
      `${prefix} ${path}:3 loads '@zukhruf/sqlite-notify/thread' with import(), whose install, create and options this cannot follow, so it stays; build each store over a SqliteDatabase by hand.`,
      `${prefix} ${path}:4 exports FileOptions, which @zukhruf/sqlite-notify no longer exports, so it stays; drop it, and type the options of a thread as ConstructorParameters<typeof NotificationsThread>[0], and give a Notifications new SqliteDatabase(open(<its path>, ${journal})) of '@zukhruf/database/sqlite' and '@zukhruf/sqlite-open' in the files that import it, by hand.`,
      `${prefix} ${path}:5 exports SqliteJobQueueSettings, which is SqliteJobQueueOptions now, so it stays; export SqliteJobQueueOptions, and rename it in the files that import it, by hand.`,
    ],
  );
});

test('a second run changes nothing and logs nothing', async () => {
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
  const first = await captureLogs(() =>
    moveSqliteQueueAndNotifyToDatabase(tree),
  );
  const once = tree.read(path, 'utf8');
  assert.equal(first.info.length, 9);
  const manifest = readJson(tree, 'package.json');

  const logs = await captureLogs(() =>
    moveSqliteQueueAndNotifyToDatabase(tree),
  );

  assert.equal(tree.read(path, 'utf8'), once);
  assert.deepEqual(readJson(tree, 'package.json'), manifest);
  assert.equal(logs.info.length + logs.warn.length, 0);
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
    test(`new SqliteJobQueue(database) over ${title} is the new form, so it changes nothing and logs nothing`, async () => {
      const tree = sqliteTree();
      const path = 'apps/api/src/queue.ts';
      const text = `import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { SqliteJobQueue } from '@zukhruf/sqlite-queue';

${code}
`;
      tree.write(path, text);

      const logs = await captureLogs(() =>
        moveSqliteQueueAndNotifyToDatabase(tree),
      );

      assert.equal(tree.read(path, 'utf8'), text);
      assert.equal(logs.info.length + logs.warn.length, 0);
    }),
);
