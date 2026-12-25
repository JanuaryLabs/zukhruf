import { isDeepStrictEqual } from 'node:util';

import { isRecord } from '../shared/is-record.ts';
import { type Serializer, omitRefused } from './omit-refused.ts';
import { isNames, markOmitted, omittedFields } from './omitted-fields.ts';
import { RemoteSerializationError } from './remote-serialization-error.ts';
import { ServerError } from './server-error.ts';

/** A class whose instances the codec rebuilds. Its constructor never runs on the decoding end. */
export type ErrorClass = abstract new (...args: never[]) => Error;

/** An error as it crosses: its class, its text and its own fields; `cause` crosses the same way. */
export interface EncodedError {
  /** The name of the error's own class: the `name` of its constructor. */
  name: string;
  message: string;
  stack: string | undefined;
  /**
   * The error's own properties other than `message`, `stack` and `cause`, such
   * as `code`, and `name` when it is an own property. An error of a listed
   * class that is rebuilt without a `name` here has the one of the class's
   * prototype: `Error`, when only the constructor sets the name.
   */
  fields: Record<string, unknown>;
  cause?: EncodedReason;
  /** The names of what was left out: each own field, and `message`, `stack` or `cause`, that the codec could not read or that a serializer or a channel refused (rpc ADR 0008). */
  omitted?: readonly string[];
}

/**
 * A thrown value that is not an error crosses as it is. JSON has no text for
 * `undefined`, a function or a symbol and drops the member, so a record with
 * no keys is a value that arrives as `undefined`.
 */
export interface EncodedValue {
  value?: unknown;
}

/**
 * A `DOMException` as it crosses: its name, which sets its `code`, its text
 * and its cause. WebIDL serializes a DOMException by its name, message and
 * stack, and so does the codec, with the cause, which the codec keeps for
 * every error. A subclass crosses as a plain DOMException, as WebIDL's steps
 * give it, and the own fields of a subclass, such as those of
 * `QuotaExceededError`, stay behind.
 */
export interface EncodedDOMException {
  domException: {
    name: string;
    message: string;
    stack: string | undefined;
    cause?: EncodedReason;
    /** `message`, `stack` or `cause`, for each that the codec could not read, and `cause` for one that a serializer or a channel refused. */
    omitted?: readonly string[];
  };
}

export type EncodedReason = EncodedError | EncodedDOMException | EncodedValue;

/**
 * The native error classes, which the structured clone of HTML keeps by name
 * (HTML, "StructuredSerializeInternal", step for [[ErrorData]]). The codec
 * knows them without a list.
 */
const natives: readonly ErrorClass[] = [
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
];

/** The package's own errors that cross: every codec knows them, so a `Server` can answer with one. */
const own: readonly ErrorClass[] = [RemoteSerializationError];

/** The own properties that the codec carries apart from `fields`. */
const carried = new Set(['message', 'stack', 'cause']);

/**
 * The most errors of one chain of causes that cross, Cap'n Web's depth limit.
 * `structuredClone` overflows the stack at about 1,600 encoded errors, and
 * `encode` at about 9,600 (Node 26.15.0).
 */
const longestChain = 256;

/** What stands for a part of an error that the codec could not read. */
const unread = Symbol('unread');

/**
 * Turns a thrown value into data that a message channel or a JSON line can
 * carry, and back. `structuredClone` and `v8.serialize` rebuild every error as
 * its native base class and drop own fields such as `code`; this codec keeps
 * them. It rebuilds an error of a listed class, or of a native class, as an
 * instance of that class, with the peer's message, stack, cause and own
 * fields, and so `RemoteSerializationError` of this package without a list.
 * It never runs the class's constructor, so a constructor's arguments
 * and side effects do not matter. A `DOMException` arrives as a
 * `DOMException` with its name, so its `code` too. An error of any other class
 * arrives as a `ServerError` that keeps the peer's name and fields.
 * `omittedFields` names what was left out of an error, because the codec could
 * not read it or a channel refused it.
 */
export class ErrorCodec {
  readonly #classes = new Map<string, KnownClass>();

  /**
   * Throws a `RangeError` when two classes have one name, because the name is
   * what crosses, and a `TypeError` for a class that does not extend `Error`.
   * `ErrorClass` cannot refuse such a class: TypeScript compares classes by
   * their members, and a `name` and a `message` are all that an `Error` needs.
   */
  constructor(classes: readonly ErrorClass[]) {
    for (const errorClass of [...natives, ...own, ...classes]) {
      const known = this.#classes.get(errorClass.name);
      if (known?.errorClass === errorClass) continue;
      if (known) {
        throw new RangeError(
          `Two error classes are named "${errorClass.name}": the codec tells them apart by name only.`,
        );
      }
      const native = nativeBaseOf(errorClass);
      if (!native) {
        throw new TypeError(
          `The class "${errorClass.name}" does not extend the Error of this realm: the codec rebuilds errors only.`,
        );
      }
      this.#classes.set(errorClass.name, { errorClass, native });
    }
  }

  /**
   * The data of `reason`. It never throws, and `isEncodedReason` accepts all
   * that it gives: what it cannot read of an error is left out and named in
   * `omitted`. An error that goes in a message of the caller's own, such as a
   * parameter of a notification, takes the serializer of the channel of that
   * message, `structuredClone` for a thread's port: what `serialize` refuses
   * is left out and named too. A thrown value that is no error has no part to
   * leave out, so it stays as it is (rpc ADR 0008).
   */
  encode(reason: unknown, serialize?: Serializer): EncodedReason {
    const encoded = encodeReason(reason, new Set());
    return serialize ? omitRefused(encoded, serialize) : encoded;
  }

  /**
   * The error of an `EncodedError`: an instance of its listed or native class,
   * or a `ServerError`. A record with `fields` is an error, whatever other
   * member it has.
   */
  decode(encoded: EncodedError): Error;
  /** The thrown value: an error, a `DOMException`, or a value that is no error, as it is. */
  decode(encoded: EncodedReason): unknown;
  decode(encoded: EncodedReason): unknown {
    if ('fields' in encoded) return this.#decodeError(encoded);
    if ('domException' in encoded) {
      const { name, message, stack, cause, omitted } = encoded.domException;
      const error = new DOMException(
        message,
        cause ? { name, cause: this.decode(cause) } : { name },
      );
      define(error, 'stack', stack, false);
      if (omitted) markOmitted(error, omitted);
      return error;
    }
    return encoded.value;
  }

  #decodeError(encoded: EncodedError): Error {
    const known = this.#classes.get(encoded.name);
    const error: unknown = known
      ? Reflect.construct(known.native, [encoded.message], known.errorClass)
      : Reflect.construct(Error, [encoded.message], ServerError);
    if (!Error.isError(error))
      throw new TypeError(`The class ${encoded.name} made no error.`);
    if (!known) define(error, 'name', encoded.name, false);
    define(error, 'stack', encoded.stack, false);
    if (encoded.cause)
      define(error, 'cause', this.decode(encoded.cause), false);
    for (const [key, value] of Object.entries(encoded.fields)) {
      define(error, key, value, true);
    }
    if (encoded.omitted) markOmitted(error, encoded.omitted);
    return error;
  }
}

/**
 * Whether `value` has the shape that `encode` gives, checked before a received
 * reason is decoded. It tests the members in the order of `decode`, so what it
 * checks is what `decode` reads: a record with `fields` is an error, whatever
 * other member it has.
 */
export function isEncodedReason(value: unknown): value is EncodedReason {
  if (!isRecord(value)) return false;
  if ('fields' in value) {
    return (
      typeof value.name === 'string' &&
      typeof value.message === 'string' &&
      (value.stack === undefined || typeof value.stack === 'string') &&
      isRecord(value.fields) &&
      (value.cause === undefined || isEncodedReason(value.cause)) &&
      (value.omitted === undefined || isNames(value.omitted))
    );
  }
  if ('domException' in value) {
    const { domException } = value;
    return (
      isRecord(domException) &&
      typeof domException.name === 'string' &&
      typeof domException.message === 'string' &&
      (domException.stack === undefined ||
        typeof domException.stack === 'string') &&
      (domException.cause === undefined ||
        isEncodedReason(domException.cause)) &&
      (domException.omitted === undefined || isNames(domException.omitted))
    );
  }
  // An array, a Map or a bare error has no keys either, and is no encoded value.
  return Object.hasOwn(value, 'value') || isDeepStrictEqual(value, {});
}

/** `reason` as it crosses. `chain` holds the errors that lead to it by their causes. */
function encodeReason(
  reason: unknown,
  chain: ReadonlySet<Error>,
): EncodedReason {
  if (isDOMException(reason)) {
    return new ErrorEncoder(reason, chain).encodeDOMException();
  }
  if (Error.isError(reason)) {
    return new ErrorEncoder(reason, chain).encodeError();
  }
  return { value: reason };
}

/** Encodes one error of a chain of causes. What it cannot read, it leaves out and names, in the order of its reads. */
class ErrorEncoder {
  readonly #error: Error;
  /** The errors that lead to this one by their causes, and this one. */
  readonly #chain: ReadonlySet<Error>;
  readonly #omitted: string[];

  constructor(error: Error, chain: ReadonlySet<Error>) {
    this.#error = error;
    this.#chain = new Set([...chain, error]);
    this.#omitted = [...omittedFields(error)];
  }

  encodeError(): EncodedError {
    return {
      name: this.#className(),
      message: this.#message(),
      stack: this.#stack(),
      fields: this.#fields(),
      ...this.#causeAndOmitted(),
    };
  }

  encodeDOMException(): EncodedDOMException {
    const name = read(this.#error, 'name');
    return {
      domException: {
        name: typeof name === 'string' ? name : 'Error',
        message: this.#message(),
        stack: this.#stack(),
        ...this.#causeAndOmitted(),
      },
    };
  }

  /** The name of the error's own class, or its `name` when its class has none, or `Error` when it has none either, as V8 names it. */
  #className(): string {
    const prototype: unknown = Object.getPrototypeOf(this.#error);
    const constructor = isRecord(prototype)
      ? read(prototype, 'constructor')
      : undefined;
    if (typeof constructor === 'function') {
      const className = read(constructor, 'name');
      if (isFilledText(className)) return className;
    }
    const name = read(this.#error, 'name');
    return isFilledText(name) ? name : 'Error';
  }

  #message(): string {
    const text = readText(this.#error);
    if (text !== undefined) return text;
    this.#omitted.push('message');
    return '';
  }

  /** A stack that is no string, such as the call sites that an `Error.prepareStackTrace` gives, is left out: its text would pass for a stack. */
  #stack(): string | undefined {
    const stack = read(this.#error, 'stack');
    if (stack === undefined || typeof stack === 'string') return stack;
    this.#omitted.push('stack');
    return undefined;
  }

  /** An own `toJSON` is left out: `JSON.stringify` would call it on the fields and send what it gives in their place. */
  #fields(): Record<string, unknown> {
    const fields: [name: string, value: unknown][] = [];
    for (const name of Object.getOwnPropertyNames(this.#error)) {
      if (carried.has(name)) continue;
      const value = read(this.#error, name);
      const replacesFields = name === 'toJSON' && typeof value === 'function';
      if (value === unread || replacesFields) this.#omitted.push(name);
      else fields.push([name, value]);
    }
    return Object.fromEntries(fields);
  }

  /** The cause is the last part to be read, so the names are whole after it. */
  #causeAndOmitted(): Pick<EncodedError, 'cause' | 'omitted'> {
    const cause = this.#cause();
    return {
      ...(cause && { cause }),
      ...(this.#omitted.length > 0 && { omitted: this.#omitted }),
    };
  }

  /**
   * The own cause. A getter is not called: it can make a new error at each
   * read, and such a chain has no end. A cause that closes a circle, or that
   * comes after `longestChain` errors, is cut.
   */
  #cause(): EncodedReason | undefined {
    const property = Object.getOwnPropertyDescriptor(this.#error, 'cause');
    if (!property) return undefined;
    const cause: unknown = property.value;
    if (!Object.hasOwn(property, 'value') || this.#endsAt(cause)) {
      this.#omitted.push('cause');
      return undefined;
    }
    return encodeReason(cause, this.#chain);
  }

  /** Whether the chain is cut before `cause`. */
  #endsAt(cause: unknown): boolean {
    return (
      Error.isError(cause) &&
      (this.#chain.has(cause) || this.#chain.size >= longestChain)
    );
  }
}

/** The value of a field, or `unread` when reading it throws: a getter can throw anything. */
function read(target: object, field: string): unknown {
  try {
    return Reflect.get(target, field);
  } catch {
    return unread;
  }
}

/**
 * The text of a thrown value: the message of an error, or the value itself. A
 * message that is no string gives its text, as the structured clone gives it
 * (HTML, "StructuredSerializeInternal"). `undefined` when it has no text: a
 * getter or a `toString` can throw anything, and an object with no prototype
 * has no `toString`.
 */
export function readText(thrown: unknown): string | undefined {
  try {
    const value: unknown = Error.isError(thrown) ? thrown.message : thrown;
    return String(value);
  } catch {
    return undefined;
  }
}

const isFilledText = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

/**
 * Whether `value` is a `DOMException`, by its brand: the getter of `name`
 * refuses a receiver that is no DOMException (WebIDL, "attribute getter"),
 * also an object made from its prototype, which `instanceof` takes. A
 * DOMException is a native error too, so this is checked before the error.
 */
function isDOMException(value: unknown): value is DOMException {
  try {
    Reflect.get(DOMException.prototype, 'name', value);
    return true;
  } catch (refusal) {
    if (refusal instanceof TypeError) return false;
    throw refusal;
  }
}

/** A class that a codec rebuilds, and the native class that it extends, which makes the rebuilt error a native error, as `Error.isError` checks. */
interface KnownClass {
  readonly errorClass: ErrorClass;
  readonly native: ErrorClass;
}

/** The nearest native class whose prototype the instances of `errorClass` inherit, or `undefined` when they are no errors. */
function nativeBaseOf(errorClass: ErrorClass): ErrorClass | undefined {
  for (
    let prototype: unknown = errorClass.prototype;
    isRecord(prototype);
    prototype = Object.getPrototypeOf(prototype)
  ) {
    const native = natives.find(
      (candidate) => candidate.prototype === prototype,
    );
    if (native) return native;
  }
  return undefined;
}

/** An own data property, also for a key such as `__proto__`, which an assignment would not make. */
function define(
  error: Error,
  key: string,
  value: unknown,
  enumerable: boolean,
) {
  Object.defineProperty(error, key, {
    value,
    enumerable,
    writable: true,
    configurable: true,
  });
}
