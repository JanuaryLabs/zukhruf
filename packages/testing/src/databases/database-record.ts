import type { CancelOptions, Container } from '@zukhruf/docker';

import type { DockerTestbed } from '../docker/testbed.ts';
import { type Collector, KIND_LABEL, databaseName } from './collector.ts';

/** The label of a database record: the name of its database (ADR 0032). */
export const DATABASE_LABEL = 'dev.zukhruf.testing.database';

/** The label of a database record: the id of the server that holds its database. */
export const DATABASE_SERVER_LABEL = 'dev.zukhruf.testing.database.server';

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
  const record = await writeRecord(testbed, collector, server, name, cancel);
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

/** Writes the record of the database `name` after this process holds the reaper of its run. */
async function writeRecord(
  testbed: DockerTestbed,
  collector: Collector,
  server: Container,
  name: string,
  cancel: CancelOptions,
) {
  const { Labels } = await testbed.defaults(cancel);
  const client = await testbed.client(cancel);
  return client.volumes.create({
    Name: `zukhruf-testing-database-${name}`,
    Labels: {
      ...Labels,
      [DATABASE_LABEL]: name,
      [DATABASE_SERVER_LABEL]: server.id,
      [KIND_LABEL]: collector.kind,
    },
  });
}
