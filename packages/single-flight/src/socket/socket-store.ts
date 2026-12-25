import { hash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';

import type { Clock } from '@zukhruf/async';
import { PipeEndpoint } from '@zukhruf/pipes';
import { ConnectionSupervisor, ErrorCodec } from '@zukhruf/rpc';

import { FlightClient, type Lead } from '../client/flight-client.ts';
import type { Codec } from '../codec.ts';
import { ElectingConnector } from '../connection/electing-connector.ts';
import { flightElection } from '../connection/flight-election.ts';
import { LocalDirectoryConnector } from '../connection/local-directory-connector.ts';
import { FlightServer } from '../coordinator/flight-server.ts';
import {
  FlightFailedError,
  FlightInterruptedError,
  failureOf,
} from '../errors.ts';
import type {
  FlightLead,
  FlightStore,
  Joined,
  RunOptions,
} from '../flight-store.ts';
import { KeyLocks } from '../key-lock/key-locks.ts';
import type { Outcome } from '../protocol/flight-protocol.ts';

/** Milliseconds between two tries to take a key's lock (backlog #4433). */
const POLL_INTERVAL = 10;

/** The low bits of a token count grants within a term; the high bits are the term's epoch (`EpochTokenSource`). */
const SEQUENCE_BITS = 32n;

/** Makes the leader's error again for a joiner: an instance of a native class, or an error with the name of any other class. */
const errorCodec = new ErrorCodec([]);

export interface SocketStoreOptions<T> {
  /** Turns the flight's value into text for the processes that joined it, and back. */
  codec: Codec<T>;
  /** The clock of every wait of the group: `globalThis` in production, a fake clock in a test. */
  clock: Clock;
  /**
   * The longest silence, in milliseconds, that the other processes accept
   * from this process while it is the coordinator. A process ends a
   * coordinator that is silent for longer, for example one stopped with
   * SIGSTOP, and a survivor takes over. The default is the one of
   * `SqliteElection`.
   */
  leaseDuration?: number;
}

/**
 * The callers of a key share a flight in this process and in every process
 * that uses the same directory. One process of the group is elected the
 * coordinator. Each call asks it, in one step, to lead a new flight of the
 * key or to join the flight in progress. The leader runs the work, and the
 * coordinator pushes the outcome to every joiner.
 */
export class SocketStore<T> implements FlightStore<T>, AsyncDisposable {
  readonly #client: FlightClient;
  readonly #codec: Codec<T>;
  /** The flight servers this process started; disposing closes them. */
  readonly #servers = new AsyncDisposableStack();

  /**
   * @param directory The local folder where the processes that share flights
   * meet. They keep `flight.lock`, `flight.epoch` and the folder
   * `execution-locks` there, so every process that names the same folder is
   * in one group, and callers of one key share a flight across that group.
   * There is no default: one shared default would put every application on
   * the host into one group, and unrelated applications that use the same key
   * would join each other's flights. It must be on a local file system.
   */
  constructor(
    directory: string,
    { codec, clock, leaseDuration }: SocketStoreOptions<T>,
  ) {
    this.#codec = codec;
    // The socket lives in the folder of @zukhruf/pipes, not in `directory`, so
    // a long directory cannot exceed the socket path limit. Its name hashes the
    // real path, which has the on-disk case and no symlink: every spelling of
    // one directory meets at one socket (ADR 0012).
    mkdirSync(directory, { recursive: true });
    const endpoint = new PipeEndpoint(
      hash('sha256', realpathSync.native(directory)).slice(0, 32),
      { prefix: 'zukhruf-single-flight' },
    );
    const election = flightElection(directory, clock, leaseDuration);
    const locks = new KeyLocks(directory, POLL_INTERVAL, clock);
    this.#client = new FlightClient(
      new ConnectionSupervisor(
        new LocalDirectoryConnector(
          directory,
          new ElectingConnector({
            address: endpoint.address,
            election,
            clock,
            serve: async (term) => {
              // Until serving has fully started, a failure closes the new server, so no server outlives its term.
              await using starting = new AsyncDisposableStack();
              starting.adopt(
                await FlightServer.start(endpoint, term, { locks }),
                (started) => started.close(),
              );
              this.#servers.use(starting.move());
            },
          }),
        ),
      ),
      {
        locks,
        // The election writes a new term's epoch before its coordinator answers anything.
        isCurrentTerm: async (token) =>
          (await election.lastEpoch()) <= token.value >> SEQUENCE_BITS,
      },
    );
  }

  /** A joiner gets the leader's value through the codec, or rejects with `FlightFailedError` or `FlightInterruptedError`. */
  async join(key: string, { signal, onJoin }: RunOptions): Promise<Joined<T>> {
    const answer = await this.#client.run(key, { signal, onJoin });
    switch (answer.kind) {
      case 'landed':
        return { value: this.#read(key, answer.outcome) };
      case 'interrupted':
        throw new FlightInterruptedError(key);
      case 'lead':
        return { led: this.#lead(answer.lead) };
    }
  }

  /** Disconnects, and stops serving as the coordinator: the other processes elect a successor. */
  async [Symbol.asyncDispose]() {
    await this.#client.close();
    await this.#servers.disposeAsync();
  }

  /**
   * The value crosses to the joiners as the codec's text, and the leader gets
   * `decode(encode(value))` too, so every caller sees the value in one shape.
   * A lost flight's joiners were told that it is interrupted, so its value
   * reaches nobody.
   */
  #lead(lead: Lead): FlightLead<T> {
    const codec = this.#codec;
    return {
      token: lead.token,
      signal: lead.signal,
      land(value) {
        // Typed as a string, but `JSON.stringify` gives `undefined` for a value
        // with no JSON text. The coordinator ignores a landing that is not
        // text, so the flight fails here, as when `encode` throws.
        const text: unknown = codec.encode(value);
        if (typeof text !== 'string')
          throw new TypeError(
            `The codec's encode gave a value of type ${typeof text}, not a string`,
          );
        lead.signal.throwIfAborted();
        lead.land({ value: text });
        return codec.decode(text);
      },
      fail: (error) => lead.land({ failure: failureOf(error) }),
      [Symbol.dispose]: () => lead.ended(),
    };
  }

  #read(key: string, outcome: Outcome): T {
    if ('failure' in outcome) {
      const { name, message, code } = outcome.failure;
      throw new FlightFailedError(
        key,
        errorCodec.decode({
          name,
          message,
          // The leader's stack does not cross, and one made here would blame this file.
          stack: undefined,
          fields: code === undefined ? {} : { code },
        }),
      );
    }
    return this.#codec.decode(outcome.value);
  }
}
