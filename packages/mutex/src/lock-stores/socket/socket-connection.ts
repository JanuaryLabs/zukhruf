import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import { isErrno } from '@zukhruf/fs';
import {
  type Connection,
  ConnectionClosedError,
  type ConnectionEvents,
} from '@zukhruf/rpc';

import { jsonLine } from './json-line.ts';
import { leaveErrorsToClose } from './leave-errors-to-close.ts';

/**
 * Newline-delimited JSON over a stream socket. A stream has no message
 * boundaries (writes arrive merged and split), so each message is one line
 * (see `jsonLine`). A line that is not JSON breaks the framing, so it closes
 * the connection; any JSON value goes to the listener, which checks it. Its
 * `close` names the error of the socket, such as `ECONNRESET`, when one ended
 * it (rpc ADR 0007).
 */
export class SocketConnection<Outgoing>
  extends EventEmitter<ConnectionEvents>
  implements Connection<Outgoing>
{
  readonly #socket: Socket;
  /** A write after the socket closed reports the error through its callback. */
  readonly #write: (line: string) => Promise<void>;

  constructor(socket: Socket) {
    super();
    this.#socket = socket;
    this.#write = promisify<string, void>(socket.write).bind(socket);
    // readline removes its own 'error' listener from the socket when the
    // interface closes on the peer's FIN, so an error after that (e.g. a reset
    // after the half-close) needs this listener of the socket's own.
    leaveErrorsToClose(socket);
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    lines.on('line', (line) => {
      try {
        this.emit('message', JSON.parse(line));
      } catch {
        socket.destroy();
      }
    });
    // readline re-emits the socket's errors (e.g. EPIPE when the peer died).
    leaveErrorsToClose(lines);
    // Every error of the socket comes before its 'close', and `errored` keeps it.
    socket.once('close', () => this.emit('close', socket.errored ?? undefined));
  }

  /**
   * Encodes `message` at once: a value that JSON cannot encode, such as a
   * BigInt or a cycle, throws its `TypeError` here, and nothing is written
   * (rpc ADR 0005).
   */
  send(message: Outgoing): Promise<void> {
    return this.#writeLine(jsonLine(message));
  }

  async #writeLine(line: string): Promise<void> {
    try {
      await this.#write(line);
    } catch (error) {
      // The write that meets the closed peer fails with EPIPE, and each write after it with ERR_STREAM_DESTROYED.
      if (isErrno(error, 'EPIPE') || isErrno(error, 'ERR_STREAM_DESTROYED')) {
        throw new ConnectionClosedError({ cause: error });
      }
      throw error;
    }
  }

  ref() {
    this.#socket.ref();
  }

  unref() {
    this.#socket.unref();
  }

  async close() {
    this.#socket.destroy();
  }

  /**
   * Closes after the peer read every message sent before: half-closes, and
   * resolves once the peer closed its side too. It keeps the process alive
   * until then, so it suits only a peer that answers, such as a lock server
   * in this process.
   */
  async end() {
    if (this.#socket.destroyed) return;
    const closed = new Promise((resolve) =>
      this.#socket.once('close', resolve),
    );
    this.#socket.ref();
    this.#socket.end();
    await closed;
  }
}
