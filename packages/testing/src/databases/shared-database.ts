import type { CancelOptions, Container } from '@zukhruf/docker';
import type { UndoStep } from '@zukhruf/docker-reaper';

import { pullingMissingImages } from '../docker/pull-missing-images.ts';
import { type DockerTestbed, processOwner } from '../docker/testbed.ts';
import { type DatabaseCollector, databaseName } from './collector.ts';
import { dropLogin, sqlserver } from './sqlserver-collector.ts';

/** A database that `database()` created in a shared server. */
export interface SharedDatabase {
  readonly name: string;
  /**
   * Drops the database, then removes its undo step. A drop that fails rejects
   * and keeps the step, so the database goes when this process ends.
   */
  drop(): Promise<void>;
  /**
   * Removes the undo step and keeps the database, as the Orphan deletion
   * policy of Kubernetes keeps a dependent: the server owns the database from
   * then on.
   */
  orphan(): Promise<void>;
}

/**
 * Creates a database with `create` in the shared server `server`, after the
 * undo step that drops it when this process ends first. The step names the
 * server's id, not its name: a server that a later process starts for the same
 * request has the same name and does not hold this database. A `create` that
 * rejects drops the database with `drop` if it exists and removes the step,
 * then rejects. `drop` drops the database `name` if it exists, and resolves when
 * the server is gone or stopped, which took its databases with it. The signal
 * ends the wait for the step, and `create` takes it itself.
 */
export async function createSharedDatabase(
  testbed: DockerTestbed,
  collector: DatabaseCollector,
  server: Container,
  drop: (name: string) => Promise<void>,
  create: (name: string) => Promise<unknown>,
  cancel: CancelOptions = {},
): Promise<SharedDatabase> {
  const name = databaseName();
  const step = await recordUndo(
    testbed,
    server,
    collector.execute(collector.drop(name)),
    cancel,
  );
  const database: SharedDatabase = {
    name,
    async drop() {
      await drop(name);
      await step.keep();
    },
    orphan: () => step.keep(),
  };
  await using failed = new AsyncDisposableStack();
  failed.defer(() => database.drop());
  await create(name);
  failed.move();
  return database;
}

/**
 * Creates the login `login` of the SQL Server `server`, with its user in
 * `database`, with `create`, after the undo step that drops it when this
 * process ends first. A login belongs to the server, so the drop of its
 * database leaves it (ADR 0054). The last step of a container runs first, so
 * the login goes before its database. A `create` that rejects drops the login
 * with `drop` and removes the step, then rejects. The disposal drops the
 * login, then removes its step; a drop that fails rejects and keeps the step.
 */
export async function createRecordedLogin(
  testbed: DockerTestbed,
  server: Container,
  database: string,
  login: string,
  drop: () => Promise<void>,
  create: () => Promise<unknown>,
  cancel: CancelOptions = {},
): Promise<AsyncDisposable> {
  const step = await recordUndo(
    testbed,
    server,
    sqlserver.execute(dropLogin(login, database)),
    cancel,
  );
  const disposal = async () => {
    await drop();
    await step.keep();
  };
  await using failed = new AsyncDisposableStack();
  failed.defer(disposal);
  await create();
  failed.move();
  return { [Symbol.asyncDispose]: disposal };
}

/**
 * Records `command`, which runs in `server` when this process ends before the
 * step does. The callers never dispose the step, because that runs the
 * command: SQL Server drops through mssql, since sqlcmd crashes at times
 * (#6803, #7475).
 */
async function recordUndo(
  testbed: DockerTestbed,
  server: Container,
  command: string[],
  cancel: CancelOptions,
): Promise<UndoStep> {
  return pullingMissingImages(
    await testbed.client(cancel),
    async () => {
      const owner = await processOwner(testbed, cancel);
      return owner.undoIn(server, command, cancel);
    },
    cancel,
  );
}
