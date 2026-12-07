import { hash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';

import { type Clock, untilAborted } from '@zukhruf/async';
import type { FencedLease } from '@zukhruf/fencing';
import { LeaseLostError } from '@zukhruf/lease';
import { PipeEndpoint } from '@zukhruf/pipes';
import { ConnectionSupervisor } from '@zukhruf/rpc';

import { FlightClient, type Lead } from './client/flight-client.ts';
import type { Codec } from './codec.ts';
import { ElectingConnector } from './connection/electing-connector.ts';
import { flightElection } from './connection/flight-election.ts';
import { LocalDirectoryConnector } from './connection/local-directory-connector.ts';
import { FlightServer } from './coordinator/flight-server.ts';
import {
  FlightFailedError,
  FlightInterruptedError,
  failureOf,
} from './errors.ts';
import { KeyLocks } from './key-lock/key-locks.ts';
import type { Outcome } from './protocol/flight-protocol.ts';

/** Milliseconds between two tries to take a key's lock (backlog #4433). */
const POLL_INTERVAL = 10;

/** The low bits of a token count grants within a term; the high bits are the term's epoch (`EpochTokenSource`). */
const SEQUENCE_BITS = 32n;

export interface SingleFlightOptions<T> {
  /**
   * The local folder where the processes that share flights meet. They keep
   * `flight.lock`, `flight.epoch` and the folder `execution-locks` there, so
   * every process that names the same folder is in one group, and callers of
   * one key share a flight across that group. There is no default: one shared
   * default would put every application on the host into one group, and
   * unrelated applications that use the same key would join each other's
   * flights. It must be on a local file system.
   */
  directory: string;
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

export interface RunOptions {
  /** Called once, when this caller joins a flight that another caller leads. */
  onJoin?: (() => void) | undefined;
  /** Stops the wait of this caller only, which then rejects with `signal.reason`. The flight runs on. */
  signal?: AbortSignal | undefined;
}

/** What a caller gets: the value of the flight, and whether the caller joined a flight that another caller led. */
export interface FlightValue<T> {
  readonly value: T;
  readonly joined: boolean;
}

/** How the leader's own flight ended for the leader's caller. */
type Settled<T> = { value: T } | { error: unknown };

/**
 * Callers of one key share the flight in progress, in this process and in
 * every process that uses the same directory. One process of the group is
 * elected the coordinator. Each call asks it, in one step, to lead a new
 * flight of the key or to join the flight in progress. The leader runs the
 * work, and the coordinator pushes the outcome to every joiner.
 */
export class SingleFlight<T> implements AsyncDisposable {
  readonly #client: FlightClient;
  readonly #codec: Codec<T>;
  /** The flight servers this process started; disposing closes them. */
  readonly #servers = new AsyncDisposableStack();

  constructor({
    directory,
    codec,
    clock,
    leaseDuration,
  }: SingleFlightOptions<T>) {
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

  /**
   * Runs `work` for `key` as the leader of a new flight, or joins the flight
   * of `key` in progress. `work` gets the flight's lease: its token, and a
   * signal that aborts with `LeaseLostError` once the flight is no longer this
   * leader's. After that loss, the leader's call rejects with `LeaseLostError`,
   * also when the work throws its own error. A joiner gets the leader's value
   * through the codec, or rejects with `FlightFailedError` or
   * `FlightInterruptedError`.
   */
  async run(
    key: string,
    work: (lease: FencedLease) => Promise<T>,
    { onJoin, signal }: RunOptions = {},
  ): Promise<FlightValue<T>> {
    const answer = await this.#client.run(key, { signal, onJoin });
    switch (answer.kind) {
      case 'landed':
        return { value: this.#read(key, answer.outcome), joined: true };
      case 'interrupted':
        throw new FlightInterruptedError(key);
      case 'lead': {
        // The signal stops only this caller's wait. The flight runs on for its joiners.
        const settled = await untilAborted(
          this.#fly(key, work, answer.lead),
          signal,
        );
        if ('error' in settled) throw settled.error;
        return { value: settled.value, joined: false };
      }
    }
  }

  /** Disconnects, and stops serving as the coordinator: the other processes elect a successor. */
  async [Symbol.asyncDispose]() {
    await this.#client.close();
    await this.#servers.disposeAsync();
  }

  /** Runs the work and lands its outcome. Never rejects, so a caller that stopped waiting leaves no rejection behind. */
  async #fly(
    key: string,
    work: (lease: FencedLease) => Promise<T>,
    lead: Lead,
  ): Promise<Settled<T>> {
    const { token, signal: lost } = lead;
    try {
      let text: string;
      try {
        text = this.#codec.encode(await work({ token, signal: lost }));
      } catch (error) {
        lead.land({ failure: failureOf(error) });
        // After a loss, every failure rejects with LeaseLostError: the outcome reaches no joiner (ADR 0007, as ADR 0010 amends it).
        if (!lost.aborted || error === lost.reason) return { error };
        return { error: new LeaseLostError(key, { cause: error }) };
      }
      // A lost flight's joiners were told that it is interrupted, so this value reaches nobody.
      if (lost.aborted) return { error: lost.reason };
      lead.land({ value: text });
      try {
        return { value: this.#codec.decode(text) };
      } catch (error) {
        return { error };
      }
    } finally {
      lead.ended();
    }
  }

  #read(key: string, outcome: Outcome): T {
    if ('failure' in outcome) throw new FlightFailedError(key, outcome.failure);
    return this.#codec.decode(outcome.value);
  }
}
