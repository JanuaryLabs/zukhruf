// The worker thread of a NotificationsThread: it runs the notifications on
// the file and serves them to the host over the port to its parent.
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import {
  Client,
  ConnectionSupervisor,
  ParentPortConnection,
  type RpcMessage,
  Server,
} from '@zukhruf/rpc';
import { WriteAheadLog, open } from '@zukhruf/sqlite-open';

import { Notifications } from '../notifications.ts';
import { HostClock } from './host-clock.ts';
import {
  type ClockKind,
  type EngineOptions,
  type HostMethods,
  type ThreadMethods,
  errors,
  hostAnswers,
  tag,
  threadParams,
} from './protocol.ts';

/** The notifications of the thread, and the connection that it built for them: none until the host opens them. */
type Engine =
  | { kind: 'unopened' }
  | {
      kind: 'open';
      notifications: Notifications;
      connection: DatabaseSync;
    };

/** The methods the host calls, on the notifications of this thread. */
class NotifyThread implements ThreadMethods {
  readonly #host: Client<HostMethods>;
  readonly #clock: HostClock;
  readonly #link: ConnectionSupervisor<RpcMessage>;
  #engine: Engine = { kind: 'unopened' };

  constructor(
    host: Client<HostMethods>,
    link: ConnectionSupervisor<RpcMessage>,
  ) {
    this.#host = host;
    this.#link = link;
    this.#clock = new HostClock(host);
  }

  /** Opens the file with synchronous FULL, and builds the notifications over a database of this thread (ADR 0016). */
  open(options: EngineOptions, kind: ClockKind) {
    const host = this.#host;
    const { path, ...limits } = options;
    const connection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    let notifications: Notifications;
    try {
      notifications = new Notifications(new SqliteDatabase(connection), {
        ...limits,
        clock: kind === 'remote' ? this.#clock : globalThis,
      });
    } catch (error) {
      connection.close();
      throw error;
    }
    notifications.on('notification', (notification) =>
      host.notify('notification', [notification]),
    );
    // Every error goes to the host, which emits it as the main thread does,
    // also when nobody listens there.
    notifications.on('error', (error) =>
      host.notify('error', [errors.encode(error, structuredClone)]),
    );
    notifications.on('warning', (warning) =>
      host.notify('warning', [errors.encode(warning, structuredClone)]),
    );
    this.#engine = { kind: 'open', notifications, connection };
  }

  listen(channel: string) {
    return this.#open().notifications.listen(channel);
  }

  unlisten(channel: string) {
    return this.#open().notifications.unlisten(channel);
  }

  notify(channel: string, payload: string) {
    this.#open().notifications.notify(channel, payload);
  }

  /** Disposes the notifications, then closes the connection that the thread built for them. */
  async dispose() {
    const engine = this.#open();
    try {
      await engine.notifications[Symbol.asyncDispose]();
    } finally {
      if (engine.connection.isOpen) engine.connection.close();
    }
  }

  time(now: number) {
    this.#clock.update(now);
  }

  fire(timer: number) {
    this.#clock.fire(timer);
  }

  /**
   * A TestClock gives its targets a turn of the event loop before it asks
   * them (clock.js:193-200). The notifications' loop is this thread's, so the
   * turn is taken here: a wake that came before the question has read the
   * queue and sent its notifications before this answer.
   */
  async idle() {
    await setImmediate();
  }

  async end() {
    await this.#link.close();
  }

  #open(): Extract<Engine, { kind: 'open' }> {
    if (this.#engine.kind === 'unopened') {
      throw new Error('The notifications thread has no open notifications.');
    }
    return this.#engine;
  }
}

if (!parentPort) {
  throw new Error('The notifications thread runs only as a worker thread.');
}
const link = new ConnectionSupervisor(
  new ParentPortConnection<RpcMessage>(parentPort, { tag }),
);
const host = new Client<HostMethods>(link, { errors, answers: hostAnswers });

new Server(new NotifyThread(host, link), {
  methods: threadParams,
  errors,
}).serve(link);
