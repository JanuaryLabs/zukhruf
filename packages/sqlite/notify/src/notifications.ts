import { EventEmitter } from 'node:events';
import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';

import { type Clock, Future, Lock } from '@zukhruf/async';
import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import { PresenceGroup } from '@zukhruf/fs';
import { transaction } from '@zukhruf/sqlite-transaction';

import { integer, integerOrNull, text } from './columns.ts';
import { DisposedError } from './disposed-error.ts';
import { checkChannel, checkPayload } from './limits.ts';
import {
  type Listening,
  type QueuedNotification,
  UnregisteredListener,
} from './listening.ts';
import { QueueFullError } from './queue-full-error.ts';
import { RemovalCheck } from './removal-check.ts';
import { HIGHEST_ID } from './schema.ts';
import { type Addressed, Wakes } from './wakes.ts';

/** The `Notification` of `pg` (node-postgres): the same fields and types. */
export interface Notification {
  processId: number;
  channel: string;
  payload: string;
}

// Postgres's default queue holds at least this many notifications of the
// largest payload, one for each page (ADR 0005).
const DEFAULT_MAX_QUEUED = 1_048_576;
// A trim at most once a second deletes at most this many rows, about 2 ms
// (research 20i).
const TRIM_INTERVAL = 1000;
const TRIM_LIMIT = 10_000;

// The tables of the notification queue, the listeners and their channels,
// which the first listen or notify provisions with rows 'keep' (docs/adr/
// 0015). The name and the text of each table are those of the releases
// before, so the ledger rows of a file that they made match.
const notifyDeclaration = {
  name: '@zukhruf/sqlite-notify/schema',
  statements: [
    // AUTOINCREMENT: a plain INTEGER PRIMARY KEY gives the ids of trimmed rows
    // again, and a listener whose last id is higher never reads the new rows
    // (research 20b T2).
    `CREATE TABLE zukhruf_notify_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    payload TEXT NOT NULL,
    process_id INTEGER NOT NULL
  ) STRICT`,
    `CREATE TABLE zukhruf_notify_listener (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL UNIQUE,
    position INTEGER NOT NULL,
    process_id INTEGER NOT NULL
  ) STRICT`,
    `CREATE INDEX zukhruf_notify_listener_position ON zukhruf_notify_listener (position)`,
    // No foreign key: a caller's connection can have foreign_keys off, so the
    // package removes the channel rows of a listener with its listener row.
    `CREATE TABLE zukhruf_notify_channel (
    channel TEXT NOT NULL,
    listener TEXT NOT NULL,
    PRIMARY KEY (channel, listener)
  ) STRICT, WITHOUT ROWID`,
  ],
};

/**
 * Postgres's LISTEN and NOTIFY for one SQLite file, among the programs of one
 * computer. After an `error`, a listener can have a notification that it does
 * not know of, so read the state again. A `warning` keeps no notification
 * from a listener (ADR 0019).
 */
export class Notifications
  extends EventEmitter<{
    notification: [Notification];
    error: [unknown];
    warning: [unknown];
  }>
  implements AsyncDisposable
{
  readonly #database: SqliteDatabase;
  readonly #path: string;
  // The listeners of the file that run, in the folder beside it (ADR 0011).
  readonly #listeners: PresenceGroup;
  readonly #clock: Clock;
  readonly #maxQueued: number;
  readonly #wakes: Wakes;
  #sender: Sender = { kind: 'unprepared' };
  // The channels as the calls asked, at once: unlisten stops a channel before
  // its row is removed.
  readonly #wanted = new Set<string>();
  // listen, unlisten and dispose change the listener one after another.
  readonly #changes = new Lock();
  #listener: Listener = { kind: 'idle' };
  #lastTrim = -Infinity;
  #lifetime: Lifetime = { kind: 'open' };

  /**
   * Runs no query: the first `listen` or `notify` provisions the tables
   * (ADR 0015). Throws TypeError for a database in memory, which no other
   * program can open.
   */
  constructor(
    database: SqliteDatabase,
    options: {
      readonly clock: Clock;
      /** Rows above the lowest listener position; default 1_048_576 (ADR 0005). */
      readonly maxQueuedNotifications?: number;
    },
  ) {
    super();
    const path = database.connection.location();
    if (path === null)
      throw new TypeError(
        'A database in memory has no file that another program can open; give a database on a file.',
      );
    this.#database = database;
    this.#path = path;
    this.#listeners = new PresenceGroup(`${path}.listeners`);
    this.#clock = options.clock;
    this.#maxQueued = options.maxQueuedNotifications ?? DEFAULT_MAX_QUEUED;
    this.#wakes = new Wakes({
      connection: database.connection,
      listeners: this.#listeners,
      clock: this.#clock,
      own: () =>
        this.#listener.kind === 'listening'
          ? this.#listener.listening
          : undefined,
      fail: this.#fail,
      warn: this.#warn,
    });
  }

  /** Resolves when the registration has committed; each notification that commits after it comes to `notification`. */
  async listen(channel: string): Promise<void> {
    checkChannel(channel);
    this.#assertOpen();
    this.#prepared();
    this.#wanted.add(channel);
    await this.#changes.run(
      async () => {
        if (!this.#wanted.has(channel)) return;
        try {
          if (this.#listener.kind === 'listening') {
            this.#listener.listening.add(channel);
            return;
          }
          const listening = await new UnregisteredListener({
            path: this.#path,
            listeners: this.#listeners,
            clock: this.#clock,
            deliver: (row) => this.#deliver(row),
            fail: this.#fail,
            warn: this.#warn,
          }).register(channel);
          this.#listener = { kind: 'listening', listening };
        } catch (error) {
          this.#wanted.delete(channel);
          throw error;
        }
      },
      { signal: undefined },
    );
  }

  /** Stops the notifications of the channel at once; the last one removes the listener's row and closes its socket. */
  async unlisten(channel: string): Promise<void> {
    checkChannel(channel);
    this.#assertOpen();
    this.#wanted.delete(channel);
    await this.#changes.run(
      async () => {
        if (this.#listener.kind !== 'listening') return;
        if (await this.#listener.listening.remove(channel))
          this.#listener = { kind: 'idle' };
      },
      { signal: undefined },
    );
  }

  /**
   * Inserts the notification in the current transaction of the sending
   * connection, or in a BEGIN IMMEDIATE transaction of its own. The wakes go
   * out inside the call that ends that transaction (ADR 0019). The first call
   * provisions the tables first: in the caller's transaction when there is
   * one, otherwise before the notify's own.
   */
  notify(channel: string, payload = ''): void {
    checkChannel(channel);
    checkPayload(payload);
    this.#assertOpen();
    const sender = this.#prepared();
    const dead = this.#wakes.dead();
    // A transaction of the call's own that returns has committed the removal
    // of the dead listeners' rows. A removal in a savepoint commits or rolls
    // back with the caller's transaction, whose outcome node:sqlite does not
    // report (ADR 0010).
    const connection = this.#database.connection;
    const own = !connection.isTransaction;
    transaction(
      connection,
      () => {
        for (const id of dead.keys()) {
          sender.removeChannels.run(id);
          sender.removeListener.run(id);
        }
        // The highest id minus the lowest position: two reads of indexes,
        // exact, where a count(*) scans the table (research 20i).
        const ends = sender.ends.get();
        const lowest = integerOrNull(ends, 'lowest');
        if (
          lowest !== null &&
          integer(ends, 'highest') - lowest >= this.#maxQueued
        ) {
          // A listener that read every row can be behind with its position. It
          // writes that at this request, so a later notify finds room.
          this.#wakes.requestPositions(addressed(sender.laggards.all()));
          throw new QueueFullError();
        }
        sender.insert.run(channel, payload, process.pid);
        this.#wakes.wake([
          ...addressed(sender.addresses.all(channel)),
          ...this.#trimAtMostOnceASecond(sender),
        ]);
      },
      { mode: 'immediate' },
    );
    if (own) this.#wakes.removed(dead);
    else sender.removalCheck.removedInCallersTransaction(dead);
  }

  /** Writes the wakes that are due, ends the connections to other listeners, removes this listener's rows and closes its socket and its connection. The host's connection stays open. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#lifetime.kind === 'open')
      this.#lifetime = {
        kind: 'disposed',
        ended: Future.run(() => this.#dispose()),
      };
    await this.#lifetime.ended.wait();
  }

  async #dispose(): Promise<void> {
    this.#wanted.clear();
    await this.#changes.run(
      async () => {
        await this.#wakes.close();
        if (this.#listener.kind === 'listening') {
          const { listening } = this.#listener;
          this.#listener = { kind: 'idle' };
          await listening.end();
        }
      },
      { signal: undefined },
    );
  }

  // Gives the laggards, which the trim waits for. They are woken whatever
  // their channels, as Postgres's SignalBackends wakes the listeners that are
  // far behind (ADR 0010): a live one reads, and a dead one refuses the
  // connect.
  #trimAtMostOnceASecond(sender: Prepared): Addressed[] {
    const now = this.#clock.performance.now();
    if (now - this.#lastTrim < TRIM_INTERVAL) return [];
    this.#lastTrim = now;
    sender.trim.run();
    return addressed(sender.laggards.all());
  }

  // Each call provisions: the database returns at once once the tables fit,
  // and provisions again after a rollback undid them (ADR 0015). A statement
  // is prepared once, after the tables are there.
  #prepared(): Prepared {
    this.#database.provision(notifyDeclaration, { rows: 'keep' });
    if (this.#sender.kind === 'prepared') return this.#sender.prepared;
    const prepared = prepare(
      this.#database.connection,
      this.#wakes,
      this.#warn,
    );
    this.#sender = { kind: 'prepared', prepared };
    return prepared;
  }

  readonly #fail = (error: unknown): void => {
    this.emit('error', error);
  };

  readonly #warn = (error: unknown): void => {
    this.emit('warning', error);
  };

  // A notification listener that throws sends its error to `error`, and the
  // next notifications of the read still come.
  #deliver(row: QueuedNotification): void {
    if (!this.#wanted.has(row.channel)) return;
    try {
      this.emit('notification', {
        processId: row.processId,
        channel: row.channel,
        payload: row.payload,
      });
    } catch (error) {
      this.emit('error', error);
    }
  }

  #assertOpen(): void {
    if (this.#lifetime.kind === 'disposed') throw new DisposedError();
  }
}

function addressed(rows: Record<string, SQLOutputValue>[]): Addressed[] {
  return rows.map((row) => ({
    id: text(row, 'id'),
    address: text(row, 'address'),
  }));
}

/** The sender's statements on the host's connection, and its check of a removal in the host's transaction. */
interface Prepared {
  readonly ends: StatementSync;
  readonly insert: StatementSync;
  readonly addresses: StatementSync;
  readonly trim: StatementSync;
  readonly laggards: StatementSync;
  readonly removeChannels: StatementSync;
  readonly removeListener: StatementSync;
  readonly removalCheck: RemovalCheck;
}

function prepare(
  connection: DatabaseSync,
  wakes: Wakes,
  warn: (error: unknown) => void,
): Prepared {
  return {
    ends: connection.prepare(
      `SELECT ${HIGHEST_ID} AS highest, (SELECT min(position) FROM zukhruf_notify_listener) AS lowest`,
    ),
    insert: connection.prepare(
      'INSERT INTO zukhruf_notify_queue (channel, payload, process_id) VALUES (?, ?, ?)',
    ),
    addresses: connection.prepare(
      'SELECT l.id, l.address FROM zukhruf_notify_listener l JOIN zukhruf_notify_channel c ON c.listener = l.id WHERE c.channel = ?',
    ),
    trim: connection.prepare(
      `DELETE FROM zukhruf_notify_queue WHERE id IN (SELECT id FROM zukhruf_notify_queue WHERE id <= coalesce((SELECT min(position) FROM zukhruf_notify_listener), ${HIGHEST_ID}) ORDER BY id LIMIT ${TRIM_LIMIT})`,
    ),
    laggards: connection.prepare(
      `SELECT id, address FROM zukhruf_notify_listener WHERE position = (SELECT min(position) FROM zukhruf_notify_listener) AND position < ${HIGHEST_ID}`,
    ),
    removeChannels: connection.prepare(
      'DELETE FROM zukhruf_notify_channel WHERE listener = ?',
    ),
    removeListener: connection.prepare(
      'DELETE FROM zukhruf_notify_listener WHERE id = ?',
    ),
    removalCheck: new RemovalCheck(connection, wakes, warn),
  };
}

type Sender =
  | { readonly kind: 'unprepared' }
  | { readonly kind: 'prepared'; readonly prepared: Prepared };

type Listener =
  | { readonly kind: 'idle' }
  | { readonly kind: 'listening'; readonly listening: Listening };

type Lifetime =
  | { readonly kind: 'open' }
  | { readonly kind: 'disposed'; readonly ended: Future<void> };
