import { randomUUID } from 'node:crypto';

import {
  type Container,
  ContainerNotFoundError,
  ContainerNotRunningError,
} from '@zukhruf/docker';

import { succeeded } from './succeeded.ts';

/** The kind of a database fixture's shared server: it names the collector of the server. */
export const KIND_LABEL = 'dev.zukhruf.testing.kind';

export type Kind = 'postgres' | 'mysql' | 'mariadb' | 'sqlserver';

/** The name of a database that `database()` creates. */
export const databaseName = (): string =>
  `test_${randomUUID().replaceAll('-', '')}`;

/** The command that runs `script` with `sh` in the server's container, where `$1` is the SQL. */
export const inServer =
  (script: string) =>
  (sql: string): string[] => ['sh', '-c', script, 'sh', sql];

/**
 * The databases of one server kind, through the client in the server's
 * image.
 */
export interface Collector {
  readonly kind: Kind;
  /**
   * The command in the server's container that runs `sql`, and fails when the
   * SQL does. It reads the credential from the environment of the container,
   * so an undo step, which everybody who can use the engine can read, holds
   * none.
   */
  execute(sql: string): string[];
  /** The SQL that drops the database `name` if it exists. */
  drop(name: string): string;
  /** For the records of older versions, which the reaper in reaper.ts still drops: the variable of the server's `Config.Env` that holds the client's credential, and the credential without it. */
  readonly credential: { variable: string; fallback?: string };
  /** For the same records: the command that runs `sql` with `credential`. */
  command(credential: string, sql: string): string[];
}

/** The states of a server that took its databases with it: a shared server runs with AutoRemove. */
export const ENDED: ReadonlySet<string> = new Set([
  'exited',
  'dead',
  'removing',
]);

/**
 * Drops the database `name` in the server `container` with the client of
 * `collector`. A server that is gone or stopped took its databases with it:
 * that drop resolves. A paused server still holds them: that drop rejects.
 */
export async function dropDatabase(
  collector: Collector,
  container: Container,
  name: string,
): Promise<void> {
  try {
    await succeeded(container, collector.execute(collector.drop(name)));
  } catch (error) {
    if (error instanceof ContainerNotFoundError) return;
    if (error instanceof ContainerNotRunningError && ENDED.has(error.state))
      return;
    throw error;
  }
}
