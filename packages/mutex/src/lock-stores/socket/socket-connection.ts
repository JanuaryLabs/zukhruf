import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';

import { isErrno } from '@zukhruf/fs';
import { JsonLinesDecoder } from '@zukhruf/json';
import {
  type Connection,
  ConnectionClosedError,
  type ConnectionEvents,
} from '@zukhruf/rpc';

import { jsonLine } from './json-line.ts';
import { leaveErrorsToClose } from './leave-errors-to-close.ts';

/** The codes of a write that fails because the connection closed. */
const closedCodes = [
  // The write that meets the closed peer.
  'EPIPE',
  // A write after the peer ended its side: Node then ends this side too.
  'ERR_STREAM_WRITE_AFTER_END',
  // A write after the socket was destroyed.
  'ERR_STREAM_DESTROYED',
  // A write that waits when the peer closes with unread bytes.
  'ECONNRESET',
  // The write in progress when the socket is destroyed.
  'ECANCELED',
];

/**
 * Newline-delimited JSON over a stream socket. A stream has no message
 * boundaries (writes arrive merged and split), so each message is one line
 * (see `jsonLine`). A line that is not JSON breaks the framing, so it closes
 * the connection; an empty line is no message; any JSON value, `null` too,
 * goes to the listener, which checks it. Its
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
    // Bound now: once the peer ends its side, Node replaces `socket.write` with
    // one that destroys the socket with EPIPE.
    const write = socket.write.bind(socket);
    this.#write = promisify(
      (line: string, done: (error?: Error | null) => void) => {
        write(line, done);
      },
    );
    // The socket's errors (e.g. EPIPE when the peer died, or a reset after the
    // half-close) are left to its 'close'; Node's `Readable.toWeb()` listens
    // for them only by its own internals.
    leaveErrorsToClose(socket);
    void this.#read();
    // Every error of the socket comes before its 'close', and `errored` keeps it.
    socket.once('close', () => {
      this.emit('close', socket.errored ?? undefined);
    });
  }

  /**
   * Gives each value to the listeners, `null` too. A line that is not JSON,
   * or a listener that throws, destroys the socket with no error.
   */
  async #read(): Promise<void> {
    // preventCancel: the pipe would destroy the socket with the SyntaxError of
    // a bad line, and 'close' would name an error that is not the socket's.
    const values = Readable.toWeb(this.#socket).pipeThrough(
      new JsonLinesDecoder(),
      { preventCancel: true },
    );
    try {
      for await (const value of values) this.emit('message', value);
    } catch {
      this.#socket.destroy();
    }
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
      if (closedCodes.some((code) => isErrno(error, code))) {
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
    const closed = new Promise((resolve) => {
      this.#socket.once('close', resolve);
    });
    this.#socket.ref();
    this.#socket.end();
    await closed;
  }
}
