import { quote } from '@zukhruf/errors';

import type { Failure } from './protocol/flight-protocol.ts';

/** The work of the flight that this caller joined failed. `cause` is the error that its leader got, made again from its name, its message and its `code`. */
export class FlightFailedError extends Error {
  readonly key: string;
  declare readonly cause: Error;

  constructor(key: string, cause: Error) {
    super(`The flight of ${quote(key)} failed`, { cause });
    this.name = 'FlightFailedError';
    this.key = key;
  }
}

/**
 * The flight that this caller joined ended without an outcome: its leader's
 * process stopped, or its leader lost the flight. The work is never run again
 * for this caller; a new call starts a new flight.
 */
export class FlightInterruptedError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(
      `The flight of ${quote(key)} that this caller joined stopped before it had an outcome.`,
    );
    this.name = 'FlightInterruptedError';
    this.key = key;
  }
}

/**
 * The parts of a thrown value that cross to the joiners. Never throws, and
 * what it gives passes the check of the protocol after JSON, because the
 * coordinator ignores a landing that does not, and each joiner then waits with
 * no end. A value that is not an error keeps only its text, which is that of
 * `String` and not of `inspect`: a field of a thrown object can hold a secret,
 * and a joiner that prints its error prints the message.
 */
export function failureOf(thrown: unknown): Failure {
  try {
    if (!Error.isError(thrown)) {
      return { name: 'Error', message: String(thrown) };
    }
    // The types say text, but a throwing library can set any value. An
    // undefined name or message has no text, and reads as in
    // `Error.prototype.toString` (ECMA-262).
    const error: { name?: unknown; message?: unknown; code?: unknown } = thrown;
    const { name = 'Error', message = '', code } = error;
    const text = { name: String(name), message: String(message) };
    // JSON writes NaN and an infinite number as null.
    return typeof code === 'string' ||
      (typeof code === 'number' && Number.isFinite(code))
      ? { ...text, code }
      : text;
  } catch {
    // A getter or a `toString` can throw anything, and `String` throws for an
    // object with no prototype.
    return { name: 'Error', message: 'The thrown value cannot be read' };
  }
}
