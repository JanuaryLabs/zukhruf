import { EventEmitter } from 'node:events';

import { ConnectionClosedError } from '../connection/connection-closed-error.ts';
import type { Connection, ConnectionEvents } from '../connection/connection.ts';
import { type ChannelOptions, Envelope } from './envelope.ts';

/** The end of a message channel in Node: a worker, a child process, the process itself, or a worker port. */
interface ChannelEnd {
  on(event: string, listener: (envelope: unknown) => void): unknown;
  once(event: string | symbol, listener: (...args: unknown[]) => void): unknown;
  off(event: string | symbol, listener: (...args: unknown[]) => void): unknown;
}

/**
 * An event of the channel that tells that the peer is gone, and why, from the
 * event's arguments: `undefined` when the event tells no reason (rpc ADR 0007).
 */
export interface GoneEvent {
  readonly name: string | symbol;
  reason(...args: unknown[]): unknown;
}

/** Writes an envelope to the channel. */
type Deliver = (envelope: Record<string, unknown>) => Promise<void>;

/**
 * Where a connection is in its one life (rpc ADR 0006), as a state object
 * (mutex ADR 0009): open, lost because the peer is gone, or closed by this
 * end. Each state does its own part of `send` and `listen`.
 */
interface State {
  send(envelope: Record<string, unknown>): Promise<void>;
  listen(): void;
}

/** Sends, and listens when the adapter asks: in its constructor or at a `ref`. */
class Open implements State {
  readonly #deliver: Deliver;
  readonly #addListeners: () => void;

  constructor(deliver: Deliver, addListeners: () => void) {
    this.#deliver = deliver;
    this.#addListeners = addListeners;
  }

  send(envelope: Record<string, unknown>): Promise<void> {
    return this.#deliver(envelope);
  }

  listen() {
    this.#addListeners();
  }
}

/**
 * The peer is gone. A send still goes to the channel, which rejects it with
 * the channel's own error as the cause (rpc ADR 0005). It never listens again,
 * so a `ref` leaves nothing that keeps the process alive.
 */
class Lost implements State {
  readonly #deliver: Deliver;

  constructor(deliver: Deliver) {
    this.#deliver = deliver;
  }

  send(envelope: Record<string, unknown>): Promise<void> {
    return this.#deliver(envelope);
  }

  listen() {}
}

/** This end closed the connection: a send rejects and sends nothing, and it never listens again. */
class Closed implements State {
  send(): Promise<void> {
    return Promise.reject(new ConnectionClosedError());
  }

  listen() {}
}

/**
 * A connection over a message channel that the application uses too: an IPC
 * channel or a worker port. The messages of the connection travel in the
 * envelope of its tag, so the application's own messages, which have none,
 * are dropped (mutex ADR 0017). Each subclass decides when it listens,
 * because the listeners can keep the process alive.
 */
export abstract class SharedChannelConnection<Outgoing>
  extends EventEmitter<ConnectionEvents>
  implements Connection<Outgoing>
{
  readonly #envelope: Envelope;
  readonly #channel: ChannelEnd;
  /** A listener for each event of the channel that tells that the peer is gone; the first to hear reports the loss. */
  readonly #goneListeners: readonly {
    readonly name: string | symbol;
    readonly listener: (...args: unknown[]) => void;
  }[];
  readonly #deliver: Deliver = (envelope) => this.deliver(envelope);
  #state: State = new Open(this.#deliver, () => this.#addListeners());

  readonly #onMessage = (envelope: unknown) => {
    const message = this.#envelope.unwrap(envelope);
    if (message !== undefined) this.emit('message', message);
  };

  protected constructor(
    channel: ChannelEnd,
    goneEvents: readonly GoneEvent[],
    { tag }: ChannelOptions,
  ) {
    super();
    this.#channel = channel;
    this.#goneListeners = goneEvents.map((event) => ({
      name: event.name,
      listener: (...args: unknown[]) => this.#gone(event.reason(...args)),
    }));
    this.#envelope = new Envelope(tag);
  }

  /**
   * Rejects with `ConnectionClosedError` once this end closed the
   * connection, and sends nothing. Otherwise the channel throws its refusal
   * here, before anything is sent, and rejects only with
   * `ConnectionClosedError` (rpc ADR 0005).
   */
  send(message: Outgoing): Promise<void> {
    return this.#state.send(this.#envelope.wrap(message));
  }

  abstract ref(): void;

  abstract unref(): void;

  /** Final: the connection stops listening, and neither `send` nor `ref` opens it again. */
  async close() {
    this.#state = new Closed();
    this.stopListening();
  }

  /** Writes `envelope` to the channel. */
  protected abstract deliver(envelope: Record<string, unknown>): Promise<void>;

  /** Listens to the channel while the connection is open; does nothing after its loss or its close. */
  protected listen() {
    this.#state.listen();
  }

  protected stopListening() {
    this.#channel.off('message', this.#onMessage);
    for (const { name, listener } of this.#goneListeners) {
      this.#channel.off(name, listener);
    }
  }

  #addListeners() {
    this.#channel.on('message', this.#onMessage);
    for (const { name, listener } of this.#goneListeners) {
      this.#channel.once(name, listener);
    }
  }

  #gone(reason: unknown) {
    this.#state = new Lost(this.#deliver);
    this.stopListening();
    this.emit('close', reason);
  }
}
