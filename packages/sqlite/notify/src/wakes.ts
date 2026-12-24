import { rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';

import { type Clock, Latch, WaitGroup } from '@zukhruf/async';
import { type PresenceGroup, isErrno } from '@zukhruf/fs';
import { NoServerError, PipeAddress } from '@zukhruf/pipes';

import { TransactionEnd } from './transaction-end.ts';
import { POSITION_REQUEST, WAKE } from './wake-bytes.ts';

/** A listener as a sender reads it from its row. */
export interface Addressed {
  readonly id: string;
  readonly address: string;
}

interface OwnListener {
  readonly id: string;
  read(): void;
  readAndWritePosition(): void;
}

export interface WakesOptions {
  /** The sender's connection, whose transactions commit the notifications. */
  readonly connection: DatabaseSync;
  /** Has a member for each listener of the file that runs, under its id. */
  readonly listeners: PresenceGroup;
  /** The removal of a presence file waits on it while Windows refuses it. */
  readonly clock: Clock;
  /** The listener of the sending instance, which reads with no socket. */
  readonly own: () => OwnListener | undefined;
  /** Gets a failure after which a listener can have a notification that it does not know of. */
  readonly fail: (error: unknown) => void;
  /** Gets a failure that keeps no notification from a listener. */
  readonly warn: (error: unknown) => void;
}

/**
 * The sender's side: one connection to each listener it woke, the wakes that
 * are due when the transaction ends, and the listeners it found dead (ADR
 * 0003, ADR 0004, ADR 0019).
 */
export class Wakes {
  readonly #options: WakesOptions;
  readonly #connections = new Map<string, Connection>();
  readonly #dead = new Map<string, string>();
  // The end of the transaction is watched while the map is not empty.
  readonly #due = new Map<string, string>();
  // The listeners that a position request goes to once a connection takes it.
  readonly #requested = new Set<string>();
  readonly #transactionEnd: TransactionEnd;
  // The own listener, while its read is queued on the next microtask.
  readonly #reading = new Set<OwnListener>();
  // The removals of socket files and presence files in flight, which close
  // waits for.
  readonly #removals = new WaitGroup();

  constructor(options: WakesOptions) {
    this.#options = options;
    this.#transactionEnd = new TransactionEnd(options.connection, () =>
      this.#flush(),
    );
  }

  /** The listeners found dead, whose rows each transaction removes until `removed` forgets them. */
  dead(): ReadonlyMap<string, string> {
    return new Map(this.#dead);
  }

  /**
   * In the transaction of the notification, before its commit: connects to
   * each listener, so that the kernel wakes it when this program ends in any
   * way after the commit. One wake to each goes out when the transaction ends,
   * inside the call that ends it: the caller can work on for long after it,
   * with no turn of the event loop.
   */
  wake(listeners: readonly Addressed[]): void {
    if (listeners.length === 0) return;
    if (this.#due.size === 0) this.#transactionEnd.watch();
    const own = this.#options.own();
    for (const { id, address } of listeners) {
      this.#due.set(id, address);
      if (id !== own?.id && !this.#connections.has(id))
        this.#connect(id, address, 'before the end');
    }
  }

  /** As `wake`, for a sender that found the queue full: each listener also writes its position, so that a later send finds room. */
  requestPositions(listeners: readonly Addressed[]): void {
    for (const { id } of listeners) this.#requested.add(id);
    this.wake(listeners);
  }

  /** After a commit that removed their rows: the dead listeners are forgotten and lose their socket files and presence files. */
  removed(dead: ReadonlyMap<string, string>): void {
    if (dead.size === 0) return;
    for (const [id, address] of dead) {
      this.#dead.delete(id);
      this.#requested.delete(id);
      this.#removeFile(address);
    }
    // The sweep also takes the file of a dead listener whose rows are still
    // there: a listener with no file is as dead as one whose lock is free.
    const { listeners, clock } = this.#options;
    this.#track(listeners.sweep({ clock }));
  }

  /** Writes the wakes that are due, ends the connections, and waits for the removals of socket files. */
  async close(): Promise<void> {
    this.#flush();
    this.#transactionEnd.stop();
    const connections = [...this.#connections.values()];
    this.#connections.clear();
    await Promise.all(connections.map((connection) => connection.end()));
    await this.#removals.wait({ signal: undefined });
  }

  #flush(): void {
    const own = this.#options.own();
    for (const [id, address] of this.#due)
      if (id === own?.id) this.#read(own);
      else this.#wake(id, address);
    this.#due.clear();
  }

  // Not inside the call that ends the transaction: the read gives the
  // notifications to the caller, which is still in that call.
  #read(own: OwnListener): void {
    if (this.#reading.has(own)) return;
    this.#reading.add(own);
    queueMicrotask(() => {
      this.#reading.delete(own);
      if (this.#requested.delete(own.id)) own.readAndWritePosition();
      else own.read();
    });
  }

  // Node.js writes on a connection only once the event loop has told it that
  // the connect succeeded, and the listener can have read for that connect
  // before the commit. So a new connection, which the kernel has at once,
  // wakes the listener in place of a byte.
  #wake(id: string, address: string): void {
    const connection = this.#connections.get(id);
    if (connection?.wake() !== true) {
      connection?.abandon();
      this.#connect(id, address, 'a wake');
    }
    this.#requestPosition(id);
  }

  // A request waits for an open connection: nothing depends on when it comes.
  #requestPosition(id: string): void {
    if (!this.#requested.has(id)) return;
    if (this.#connections.get(id)?.requestPosition() === true)
      this.#requested.delete(id);
  }

  /** Connects to a listener of another instance that is not known dead. A connect before the end of the transaction that fails is tried again as the wake. */
  #connect(
    id: string,
    address: string,
    purpose: 'before the end' | 'a wake',
  ): void {
    if (this.#dead.has(id)) return;
    const connection = new Connection(address, {
      meaning: (error) => this.#meaning(id, error),
      opened: () => this.#requestPosition(id),
      ended: (end) => {
        this.#connections.delete(id);
        if (end.kind === 'lost' && purpose === 'a wake')
          this.#options.fail(end.error);
        // A listener with no free descriptor drops its connections and lives
        // on, and one that ends removed its rows before.
        if (end.kind === 'dead' || (end.kind === 'closed' && !this.#lives(id)))
          this.#dead.set(id, address);
      },
    });
    this.#connections.set(id, connection);
  }

  #meaning(id: string, error: unknown): ConnectFailure {
    if (error instanceof NoServerError)
      return { kind: this.#mayLive(id, error) ? 'queue full' : 'dead' };
    // Linux refuses with it when the listen queue is full.
    if (isErrno(error, 'EAGAIN')) return { kind: 'queue full' };
    return { kind: 'lost', error };
  }

  // A refused connect proves the listener dead on Linux, where a full listen
  // queue gives EAGAIN. On macOS a live listener whose queue is full refuses
  // too (kern.ipc.somaxconn, #5424), so its presence tells (ADR 0011). The
  // other codes find no server at the address.
  #mayLive(id: string, error: NoServerError): boolean {
    if (process.platform === 'linux' || !isErrno(error.cause, 'ECONNREFUSED'))
      return false;
    return this.#lives(id);
  }

  // A presence that cannot be read keeps the listener: the next send asks
  // again.
  #lives(id: string): boolean {
    try {
      return this.#options.listeners.has(id);
    } catch (error) {
      this.#options.warn(error);
      return true;
    }
  }

  // A killed listener's socket file stays (research 20a P1); the sender that
  // removes its row removes the file (research 20e R4, variant B). Windows
  // removes a pipe when its program exits.
  #removeFile(address: string): void {
    if (process.platform === 'win32') return;
    this.#track(rm(address, { force: true }));
  }

  #track(removing: Promise<void>): void {
    const removal = this.#removals.add();
    void removing
      .catch(this.#options.warn)
      .finally(() => removal[Symbol.dispose]());
  }
}

/**
 * What a failed connect says of the listener: it is dead; it lives and its
 * listen queue is full; or nothing, and it can miss the wake.
 */
type ConnectFailure =
  | { readonly kind: 'dead' }
  | { readonly kind: 'queue full' }
  | { readonly kind: 'lost'; readonly error: unknown };

interface ConnectionEvents {
  readonly meaning: (error: unknown) => ConnectFailure;
  /** The connection takes writes from now on. */
  readonly opened: () => void;
  /** The connection is over: the listener closed it, or no connect succeeded. */
  readonly ended: (end: ConnectFailure | { readonly kind: 'closed' }) => void;
}

type State =
  | { readonly kind: 'connecting'; readonly attempt: AbortController }
  | { readonly kind: 'open'; readonly socket: Socket }
  | { readonly kind: 'ended' };

/** One connection to one listener, from its one connect to its end. */
class Connection {
  readonly #address: string;
  readonly #events: ConnectionEvents;
  readonly #connected = new Latch();
  #state: State;

  /** On macOS and Linux the kernel has the connection when this returns, or has refused it (ADR 0019). */
  constructor(address: string, events: ConnectionEvents) {
    this.#address = address;
    this.#events = events;
    const attempt = new AbortController();
    this.#state = { kind: 'connecting', attempt };
    void new PipeAddress(address).connect({ signal: attempt.signal }).then(
      (socket) => this.#opened(socket),
      (error: unknown) => this.#failed(error),
    );
  }

  /** Gives the listener a wake, which the kernel has when this returns. `false` when the connection takes no write. */
  wake(): boolean {
    const state = this.#state;
    if (state.kind !== 'open' || !state.socket.writable) return false;
    if (state.socket.writableLength === 0) state.socket.write(WAKE);
    // The kernel took no more bytes at an earlier wake, so a byte waits in
    // Node.js for the next turn of the event loop. The listener can have read
    // every wake since, and sleep, but a new connection is a wake at once. It
    // ends at once, so a hung listener holds no bytes for it. Its failure loses
    // nothing: a full listen queue has a wake for the listener, and after any
    // other failure the byte that waits is the wake.
    else new Connection(this.#address, this.#events).abandon();
    return true;
  }

  /** Asks the listener for its position. `false` when the connection takes no write. */
  requestPosition(): boolean {
    const state = this.#state;
    if (state.kind !== 'open' || !state.socket.writable) return false;
    // A wake is written only when no byte waits in Node.js. So the second one
    // that waits is always a request, and one is enough.
    if (state.socket.writableLength < 2) state.socket.write(POSITION_REQUEST);
    return true;
  }

  /** Ends the connection at once, with no event for the sender: another one is there. */
  abandon(): void {
    const state = this.#state;
    this.#state = { kind: 'ended' };
    if (state.kind === 'connecting') state.attempt.abort();
  }

  /** Ends the connection after the wakes that the system took; drops a wake that a hung listener does not read. */
  async end(): Promise<void> {
    await this.#connected.wait();
    const state = this.#state;
    this.#state = { kind: 'ended' };
    if (state.kind !== 'open' || state.socket.closed) return;
    const { socket } = state;
    const closed = new Promise((resolve) => {
      socket.once('close', resolve);
    });
    if (socket.writableLength > 0) socket.destroy();
    else
      socket.end(() => {
        socket.destroy();
      });
    await closed;
  }

  #opened(socket: Socket): void {
    // Abandoned: the abort destroys the socket.
    if (this.#state.kind === 'ended') return;
    // The sender's connections do not keep its program alive.
    socket.unref();
    // Reading lets the listener's close arrive; it sends nothing else.
    socket.resume();
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.#state.kind === 'ended') return;
      this.#state = { kind: 'ended' };
      this.#events.ended({ kind: 'closed' });
    });
    this.#state = { kind: 'open', socket };
    this.#connected.open();
    this.#events.opened();
  }

  // A listener whose queue is full takes a connection of that queue later, and
  // reads then. So a wake that a full queue refused loses nothing.
  #failed(error: unknown): void {
    if (this.#state.kind === 'ended') return;
    this.#state = { kind: 'ended' };
    this.#connected.open();
    this.#events.ended(this.#events.meaning(error));
  }
}
