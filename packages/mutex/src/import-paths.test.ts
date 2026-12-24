import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';

/**
 * A consumer imports the package by its name, so these tests do too: a child
 * process resolves each path through the exports of package.json, the way an
 * installed copy resolves it.
 */
const run = async (source: string): Promise<unknown> => {
  const node = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { env: process.env, clock: globalThis },
  ).run();
  if (node.exitCode !== 0) throw new ExitError('node --eval', node);
  return JSON.parse(node.stdout);
};

const exportsOf = (path: string) =>
  run(
    `console.log(JSON.stringify(Object.keys(await import(${JSON.stringify(path)})).sort()));`,
  );

void test.each(
  [
    ['memory', ['MemoryStore']],
    [
      'thread',
      [
        'CoordinatorUnavailableError',
        'GrantFailedError',
        'ThreadLockCoordinator',
        'ThreadStore',
      ],
    ],
    [
      'ipc',
      [
        'CoordinatorUnavailableError',
        'GrantFailedError',
        'IpcLockCoordinator',
        'IpcStore',
      ],
    ],
    [
      'file-system',
      [
        'FileLockStore',
        'LockFileStore',
        'NetworkDirectoryError',
        'TicketQueueFileStore',
      ],
    ],
    ['sqlite', ['NetworkDirectoryError', 'SqliteStore']],
    ['postgres', ['PostgresStore']],
    ['sqlserver', ['SqlServerStore']],
    ['mysql', ['MysqlStore']],
    ['mariadb', ['MariadbStore']],
    ['docker', ['DockerEngineStore', 'DockerEngineStoreWarning']],
    [
      'socket',
      [
        'CoordinatorUnavailableError',
        'GrantFailedError',
        'LockServerWarning',
        'NetworkDirectoryError',
        'ProtocolVersionError',
        'SocketStore',
      ],
    ],
  ] as const,
  ([family, names]) =>
    test(`the ${family} lock-store family has its own import path with its stores and the errors they throw`, async () => {
      assert.deepEqual(
        await exportsOf(`@zukhruf/mutex/${family}`),
        names,
        `@zukhruf/mutex/${family}`,
      );
    }),
);

test('the root import path has only the core and no lock store', async () => {
  assert.deepEqual(await exportsOf('@zukhruf/mutex'), [
    'Key',
    'LeaseLostError',
    'Modes',
    'Mutex',
    'MutexElection',
    'MutexWarning',
    'Semaphore',
    'SkipIfBusyMode',
    'WaitMode',
    'leaseFor',
  ]);
});

test('an error that several families throw is one class on every path, so instanceof holds', async () => {
  assert.deepEqual(
    await run(`
      const thread = await import('@zukhruf/mutex/thread');
      const ipc = await import('@zukhruf/mutex/ipc');
      const socket = await import('@zukhruf/mutex/socket');
      const fileSystem = await import('@zukhruf/mutex/file-system');
      const sqlite = await import('@zukhruf/mutex/sqlite');
      console.log(JSON.stringify([
        thread.CoordinatorUnavailableError === socket.CoordinatorUnavailableError,
        ipc.GrantFailedError === socket.GrantFailedError,
        fileSystem.NetworkDirectoryError === socket.NetworkDirectoryError,
        sqlite.NetworkDirectoryError === socket.NetworkDirectoryError,
      ]));
    `),
    [true, true, true, true],
  );
});

void test.each(['remote', 'session'], (internal) =>
  test(`the ${internal} internals have no import path`, async () => {
    await assert.rejects(
      exportsOf(`@zukhruf/mutex/${internal}`),
      (error: unknown) => {
        assert.ok(Error.isError(error));
        assert.ok('stderr' in error);
        assert.match(String(error.stderr), /ERR_PACKAGE_PATH_NOT_EXPORTED/);
        return true;
      },
      `@zukhruf/mutex/${internal}`,
    );
  }),
);
