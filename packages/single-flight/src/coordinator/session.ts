import { EpochExhaustedError, FencingToken } from '@zukhruf/fencing';
import { type Connection, ConnectionClosedError } from '@zukhruf/rpc';

import {
  type FlightRequest,
  type FlightResponse,
  isFlightRequest,
} from '../protocol/flight-protocol.ts';
import type { FlightCoordinator } from './flight-coordinator.ts';
import { type Inbox, Party } from './party.ts';

/**
 * One client connection. It turns each request into a party of the
 * coordinator, and when the connection is gone, it withdraws them all: the
 * flights it leads are interrupted, and the flights it joined lose a joiner.
 */
export class Session implements Inbox {
  readonly #coordinator: FlightCoordinator;
  readonly #onTokensExhausted: (() => void) | undefined;
  readonly #parties = new Map<string, Party>();
  #phase: SessionPhase;

  constructor(
    coordinator: FlightCoordinator,
    connection: Connection<FlightResponse>,
    onTokensExhausted: (() => void) | undefined,
  ) {
    this.#coordinator = coordinator;
    this.#onTokensExhausted = onTokensExhausted;
    this.#phase = new Serving(connection);
    connection.on('message', (message) => {
      // A message that is not a flight request is ignored, and the peer keeps its flights (ADR 0008).
      if (!isFlightRequest(message)) return;
      this.#handle(message);
    });
    connection.once('close', () => this.#end());
  }

  reply(response: FlightResponse) {
    this.#phase.reply(response);
  }

  forget(id: string) {
    this.#parties.delete(id);
  }

  #handle(request: FlightRequest) {
    switch (request.op) {
      case 'run': {
        const party = this.#open(request.id);
        if (!party) return;
        if (request.flight !== undefined) {
          this.#coordinator.rejoin(party, request.key, request.flight);
          return;
        }
        void this.#coordinator
          .run(party, request.key)
          .catch((error: unknown) => this.#fail(error));
        return;
      }
      case 'land': {
        const role = this.#parties.get(request.id)?.role;
        if (role?.kind !== 'leading') {
          this.reply({ op: 'rejected', id: request.id });
          return;
        }
        this.#coordinator.land(role.flight, request.outcome);
        return;
      }
      case 'cancel':
        this.#withdraw(request.id);
        return;
      case 'reassert': {
        const party = this.#open(request.id);
        if (!party) return;
        this.#coordinator.reassert(
          party,
          request.key,
          // isFlightRequest admits only a token of decimal digits.
          new FencingToken(BigInt(request.token)),
        );
        return;
      }
    }
  }

  /**
   * A run whose token cannot be minted closes the connection, so the client
   * sends it again. An exhausted epoch goes to the owner instead: a close
   * would only send the client back to this coordinator, whose epoch stays
   * exhausted.
   */
  #fail(error: unknown) {
    if (error instanceof EpochExhaustedError && this.#onTokensExhausted) {
      this.#onTokensExhausted();
      return;
    }
    this.#phase.close();
  }

  /** A client never sends one id twice on one connection; a second request with it is ignored. */
  #open(id: string): Party | undefined {
    if (this.#parties.has(id)) return undefined;
    const party = new Party(id, this);
    this.#parties.set(id, party);
    return party;
  }

  #withdraw(id: string) {
    const party = this.#parties.get(id);
    if (!party) return;
    const role = party.role;
    party.end();
    if (role.kind === 'joining') role.flight.remove(party);
    if (role.kind === 'leading') this.#coordinator.interrupt(role.flight);
  }

  /** Ends Serving first, so nothing is answered on a connection that is gone. */
  #end() {
    this.#phase = new Ended();
    for (const id of [...this.#parties.keys()]) this.#withdraw(id);
  }
}

interface SessionPhase {
  reply(response: FlightResponse): void;
  close(): void;
}

/** The client is connected: the session answers it. */
class Serving implements SessionPhase {
  readonly #connection: Connection<FlightResponse>;

  constructor(connection: Connection<FlightResponse>) {
    this.#connection = connection;
  }

  reply(response: FlightResponse) {
    this.#connection.send(response).catch((error: unknown) => {
      // The client is gone; `close` then withdraws its parties.
      if (!(error instanceof ConnectionClosedError)) throw error;
    });
  }

  close() {
    void this.#connection.close();
  }
}

/** The client is gone: nothing is answered. */
class Ended implements SessionPhase {
  reply() {}

  close() {}
}
