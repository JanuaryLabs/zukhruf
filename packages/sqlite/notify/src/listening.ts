import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import type { Clock } from '@zukhruf/async';
import type { PresenceGroup } from '@zukhruf/fs';
import { PipeEndpoint, type PipeServer } from '@zukhruf/pipes';
import {
  SQLITE_BUSY,
  UnchangedJournal,
  open,
  sqliteResultCode,
} from '@zukhruf/sqlite-open';
import { transaction } from '@zukhruf/sqlite-transaction';

import { integer, text } from './columns.ts';
import { HIGHEST_ID } from './schema.ts';
import { POSITION_REQUEST } from './wake-bytes.ts';

/** One row of the notification queue, as the listener reads it. */
export interface QueuedNotification {
  readonly id: number;
  readonly channel: string;
  readonly payload: string;
  readonly processId: number;
}

export interface ListeningOptions {
  readonly path: string;
  /** The group that a listener joins under its id (ADR 0011). */
  readonly listeners: PresenceGroup;
  readonly clock: Clock;
  /** Gets each row of a channel that this listener listens on, in id order. */
  readonly deliver: (notification: QueuedNotification) => void;
  /** Gets a failed read: a notification can wait for the next wake. */
  readonly fail: (error: unknown) => void;
  /** Gets a failed position write, which keeps no notification from the listener. */
  readonly warn: (error: unknown) => void;
}

// The listener writes its position at most this often, but for a position
// request: a write at each wake takes the write lock from the senders (ADR
// 0019).
const POSITION_INTERVAL = 1000;

/**
 * The connections that senders made to the listener's socket. A connection
 * that comes, a byte on it and its end are each a wake: the kernel gives the
 * end of each sender, however it ends (ADR 0019).
 */
class Inbox extends EventEmitter<{
  wake: [];
  'position request': [];
}> {
  readonly #sockets = new Set<Socket>();

  accept(socket: Socket): void {
    const wake = () => {
      this.emit('wake');
    };
    this.#sockets.add(socket);
    socket.on('data', (bytes) => {
      this.emit(bytes.includes(POSITION_REQUEST) ? 'position request' : 'wake');
    });
    socket.on('end', wake);
    // A sender that goes away is normal; its close follows.
    socket.on('error', wake);
    socket.on('close', () => {
      this.#sockets.delete(socket);
    });
    wake();
  }

  destroy(): void {
    for (const socket of this.#sockets) socket.destroy();
  }
}

/**
 * A listener from its registration to its last unlisten: its presence, its
 * own connection to the file, its socket and its row. Each first `listen`
 * makes a new one, with a new listener id and a new socket.
 */
export class Listening {
  /** 16 random bytes in hex: the name of the socket and the key of the row. */
  readonly id: string;
  readonly #database: DatabaseSync;
  readonly #server: PipeServer;
  readonly #inbox: Inbox;
  readonly #presence: AsyncDisposable;
  readonly #options: ListeningOptions;
  // Each channel, with the highest id at the commit of its listen: the
  // channel delivers only the rows above it (C3).
  readonly #channels: Map<string, number>;
  readonly #rows: StatementSync;
  #last: number;
  #position: number;
  #lastPositionWrite = -Infinity;

  constructor(
    id: string,
    database: DatabaseSync,
    server: PipeServer,
    inbox: Inbox,
    presence: AsyncDisposable,
    registration: { channel: string; highest: number },
    options: ListeningOptions,
  ) {
    this.id = id;
    this.#database = database;
    this.#server = server;
    this.#inbox = inbox;
    this.#presence = presence;
    this.#options = options;
    this.#channels = new Map([[registration.channel, registration.highest]]);
    this.#last = registration.highest;
    this.#position = registration.highest;
    this.#rows = database.prepare(
      'SELECT id, channel, payload, process_id FROM zukhruf_notify_queue WHERE id > ? ORDER BY id',
    );
    inbox.on('wake', () => this.read());
    inbox.on('position request', () => this.readAndWritePosition());
  }

  /** A later listen: one BEGIN IMMEDIATE transaction inserts the channel row and reads the highest id. */
  add(channel: string): void {
    if (this.#channels.has(channel)) return;
    const highest = transaction(
      this.#database,
      () => {
        insertChannel(this.#database, channel, this.id);
        return highestId(this.#database);
      },
      { mode: 'immediate' },
    );
    this.#channels.set(channel, highest);
  }

  /** Removes the channel row; the last one ends the listener. Resolves `true` when the listener ended. */
  async remove(channel: string): Promise<boolean> {
    if (!this.#channels.has(channel)) return false;
    if (this.#channels.size === 1) {
      await this.end();
      return true;
    }
    this.#channels.delete(channel);
    this.#database
      .prepare(
        'DELETE FROM zukhruf_notify_channel WHERE channel = ? AND listener = ?',
      )
      .run(channel, this.id);
    return false;
  }

  /** Removes this listener's rows, closes its socket and its connection, and ends its presence last. */
  async end(): Promise<void> {
    if (this.#hasEnded()) return;
    this.#channels.clear();
    await using ending = new AsyncDisposableStack();
    ending.use(this.#presence);
    ending.defer(() => this.#database.close());
    ending.defer(() => closeSocket(this.#server, this.#inbox));
    transaction(
      this.#database,
      () => {
        this.#database
          .prepare('DELETE FROM zukhruf_notify_channel WHERE listener = ?')
          .run(this.id);
        this.#database
          .prepare('DELETE FROM zukhruf_notify_listener WHERE id = ?')
          .run(this.id);
      },
      { mode: 'immediate' },
    );
  }

  /** A wake: reads, and writes the position when the last write was long enough ago. */
  read(): void {
    this.#read();
    const now = this.#options.clock.performance.now();
    if (now - this.#lastPositionWrite >= POSITION_INTERVAL)
      this.#advancePosition();
  }

  /** A position request: reads, and writes the position at once. */
  readAndWritePosition(): void {
    this.#read();
    this.#advancePosition();
  }

  /**
   * Reads the rows above the last id on the listener's own connection,
   * outside a transaction, with one statement read to the end (research 20b
   * T4), and delivers the rows of its channels.
   */
  #read(): void {
    if (this.#hasEnded()) return;
    let rows: QueuedNotification[];
    try {
      rows = this.#rows.all(this.#last).map((row) => ({
        id: integer(row, 'id'),
        channel: text(row, 'channel'),
        payload: text(row, 'payload'),
        processId: integer(row, 'process_id'),
      }));
    } catch (error) {
      this.#options.fail(error);
      return;
    }
    for (const row of rows) {
      // A listener of the row before can have ended this one.
      if (this.#hasEnded()) return;
      this.#last = row.id;
      const since = this.#channels.get(row.channel);
      if (since !== undefined && row.id > since) this.#options.deliver(row);
    }
  }

  // A listener has a channel until its end.
  #hasEnded(): boolean {
    return this.#channels.size === 0;
  }

  // A write that fails waits for a later wake: a sender wakes the listener at
  // the lowest position again at each trim, and requests the position again at
  // each full queue.
  #advancePosition(): void {
    if (this.#hasEnded() || this.#last === this.#position) return;
    this.#lastPositionWrite = this.#options.clock.performance.now();
    try {
      this.#writePosition();
      this.#position = this.#last;
    } catch (error) {
      if (sqliteResultCode(error)?.code !== SQLITE_BUSY)
        this.#options.warn(error);
    }
  }

  // node:sqlite is synchronous, so a write that waits for the lock stops the
  // event loop of the listener. The busy timeout is a setting of the
  // connection (node:sqlite has none for one statement), so the write runs
  // with a busy timeout of 0: a busy file fails it at once (ADR 0005).
  #writePosition(): void {
    const timeout = integer(
      this.#database.prepare('PRAGMA busy_timeout').get(),
      'timeout',
    );
    this.#database.exec('PRAGMA busy_timeout = 0');
    try {
      this.#database
        .prepare('UPDATE zukhruf_notify_listener SET position = ? WHERE id = ?')
        .run(this.#last, this.id);
    } finally {
      this.#database.exec(`PRAGMA busy_timeout = ${timeout}`);
    }
  }
}

/**
 * A listener that has its listener id and no row yet: a first `listen` makes
 * one and registers it, which gives the `Listening`.
 */
export class UnregisteredListener {
  /** 16 random bytes in hex: the name of the socket and the key of the row. */
  readonly id = randomBytes(16).toHex();
  readonly #options: ListeningOptions;

  constructor(options: ListeningOptions) {
    this.#options = options;
  }

  /**
   * The registration: opens the listener's own connection, joins the
   * presence group, serves a new socket, and in one BEGIN IMMEDIATE transaction
   * inserts the listener row with its address and the highest id as its
   * position, and the channel row. The presence comes first, so a sender
   * never finds the row of a live listener without it (ADR 0011).
   */
  async register(channel: string): Promise<Listening> {
    const { id } = this;
    const options = this.#options;
    await using registering = new AsyncDisposableStack();
    // The listener never sets the journal: the sending connection did.
    const database = registering.adopt(
      open(options.path, { journal: new UnchangedJournal() }),
      (opened) => opened.close(),
    );
    const presence = registering.use(
      await options.listeners.join(id, { clock: options.clock }),
    );
    const endpoint = new PipeEndpoint(id, { prefix: 'zukhruf-sqlite-notify' });
    const inbox = new Inbox();
    const server = registering.adopt(
      await endpoint.listen((socket) => inbox.accept(socket)),
      (served) => closeSocket(served, inbox),
    );
    const highest = transaction(
      database,
      () => {
        const highest = highestId(database);
        database
          .prepare(
            'INSERT INTO zukhruf_notify_listener (id, address, position, process_id) VALUES (?, ?, ?, ?)',
          )
          .run(id, endpoint.address.path, highest, process.pid);
        insertChannel(database, channel, id);
        return highest;
      },
      { mode: 'immediate' },
    );
    registering.move();
    return new Listening(
      id,
      database,
      server,
      inbox,
      presence,
      { channel, highest },
      options,
    );
  }
}

function highestId(database: DatabaseSync): number {
  return integer(database.prepare(`SELECT ${HIGHEST_ID} AS id`).get(), 'id');
}

function insertChannel(
  database: DatabaseSync,
  channel: string,
  listener: string,
): void {
  database
    .prepare(
      'INSERT INTO zukhruf_notify_channel (channel, listener) VALUES (?, ?)',
    )
    .run(channel, listener);
}

// The server stops listening and Node removes the socket file; the
// connections that are open end in the same step (pipes' rule).
async function closeSocket(server: PipeServer, inbox: Inbox): Promise<void> {
  const closed = server.close();
  inbox.destroy();
  await closed;
}
