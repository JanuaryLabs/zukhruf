import type { CancelOptions, Container } from '@zukhruf/docker';

import type { DockerTestbed } from '../docker/testbed.ts';
import { type Collector, KIND_LABEL, databaseName } from './collector.ts';

/** The label of a database record: the name of its database (ADR 0032). */
export const DATABASE_LABEL = 'dev.zukhruf.testing.database';

/** The label of a database record: the id of the server that holds its database. */
export const DATABASE_SERVER_LABEL = 'dev.zukhruf.testing.database.server';

/**
 * The label of a login record: the name of its login (ADR 0054). A login
 * record has its own labels, so no pass reads it as a database record.
 */
export const LOGIN_LABEL = 'dev.zukhruf.testing.login';

/** The label of a login record: the id of the server that holds its login. */
export const LOGIN_SERVER_LABEL = 'dev.zukhruf.testing.login.server';

/** The label of a login record: the database that holds the login's user. */
export const LOGIN_DATABASE_LABEL = 'dev.zukhruf.testing.login.database';

/** A database that `database()` created in a shared server. */
export interface SharedDatabase {
  readonly name: string;
  /**
   * Drops the database, then removes its record. A drop that fails rejects
   * and keeps the record, so the reaper of the run drops the database.
   */
  drop(): Promise<void>;
  /**
   * Removes the record and keeps the database, as the Orphan deletion policy
   * of Kubernetes keeps a dependent: the server owns the database from then on.
   */
  orphan(): Promise<void>;
}

/**
 * Creates a database with `create` in the shared server `server`, after its
 * record: a volume with the run's labels, the database's name, the
 * server's id and its kind, which the reaper of the run reads to drop the
 * database when this process dies first (ADR 0032). Kubernetes writes the
 * owner of an object on the object when it creates it, by the owner's uid
 * (ownerReferences), so no object exists that no owner names. The record holds
 * the server's id, not its fingerprint: a server that a later process starts
 * with the same fingerprint does not hold this database. A `create` that
 * rejects drops the database with `drop` if it exists and removes the record,
 * then rejects. `drop` drops the database `name` if it exists, and resolves
 * when the server is gone or stopped, which took its databases with it.
 * The signal ends the waits before the write of the record, and `create`
 * takes it itself. The create of the record takes none: an abort after the
 * engine made it would leave it, and a `create` that rejects removes it.
 */
export async function createSharedDatabase(
  testbed: DockerTestbed,
  runId: string,
  collector: Collector,
  server: Container,
  drop: (name: string) => Promise<void>,
  create: (name: string) => Promise<unknown>,
  cancel: CancelOptions = {},
): Promise<SharedDatabase> {
  const name = databaseName(runId);
  const record = await writeRecord(
    testbed,
    `zukhruf-testing-database-${name}`,
    {
      [DATABASE_LABEL]: name,
      [DATABASE_SERVER_LABEL]: server.id,
      [KIND_LABEL]: collector.kind,
    },
    cancel,
  );
  const database: SharedDatabase = {
    name,
    async drop() {
      await drop(name);
      await record.remove();
    },
    async orphan() {
      await record.remove();
    },
  };
  await using failed = new AsyncDisposableStack();
  failed.defer(() => database.drop());
  await create(name);
  failed.move();
  return database;
}

/**
 * Creates the login `login` of the SQL Server `server`, with its user in
 * `database`, with `create`, after its record: a volume with the run's
 * labels, the login's name, the server's id and the database, which the
 * reaper of the run reads to drop the login when this process dies first
 * (ADR 0032, ADR 0054). A login belongs to the server, so the drop of the
 * run's databases leaves it. A `create` that rejects drops the login with
 * `drop` and removes the record, then rejects. The disposal drops the login,
 * then removes its record; a drop that fails rejects and keeps the record.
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
  const record = await writeRecord(
    testbed,
    `zukhruf-testing-login-${login}`,
    {
      [LOGIN_LABEL]: login,
      [LOGIN_SERVER_LABEL]: server.id,
      [LOGIN_DATABASE_LABEL]: database,
    },
    cancel,
  );
  const disposal = async () => {
    await drop();
    await record.remove();
  };
  await using failed = new AsyncDisposableStack();
  failed.defer(disposal);
  await create();
  failed.move();
  return { [Symbol.asyncDispose]: disposal };
}

/** Writes the record `name` with `labels` after this process holds the reaper of its run. */
async function writeRecord(
  testbed: DockerTestbed,
  name: string,
  labels: Record<string, string>,
  cancel: CancelOptions,
) {
  const { Labels } = await testbed.defaults(cancel);
  const client = await testbed.client(cancel);
  return client.volumes.create({
    Name: name,
    Labels: { ...Labels, ...labels },
  });
}
