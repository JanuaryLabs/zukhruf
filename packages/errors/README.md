# @zukhruf/errors

Make `error instanceof SomeError` true for an error of any copy of its package. One process can load two copies of a package: two installed versions, the source and the build of a workspace, or two bundles. Each copy has its own class object, and `instanceof` compares objects, so a `catch` that tests the class of one copy misses the error that the other copy threw. This is the **dual package hazard**. The package puts a key from the global symbol registry on the prototype of each error class, and gives the class a `Symbol.hasInstance` that reads the key ([ADR 0001](./docs/adr/0001-an-error-is-recognized-across-copies-by-a-symbol-for-key-on-its-prototype.md)).

The compiler checks each key: a package declares its scope once, and each class gives its own literal `name` ([ADR 0002](./docs/adr/0002-each-package-declares-one-private-error-scope-and-the-key-is-the-package-and-the-literal-name-of-the-class.md)). Only a leaf is thrown: a class with subclasses is an abstract family ([ADR 0005](./docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)). A class keeps its own base, `Error`, `TypeError` or `RangeError` ([ADR 0003](./docs/adr/0003-a-class-is-branded-by-a-call-in-its-static-block-with-no-base-class-mixin-or-decorator.md)).

A class can also say that a person can fix its error: no key, no file, a refused call. `report` turns any thrown value into what a host may print: the message of such an error, or the stack text of any other ([ADR 0006](./docs/adr/0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md)).

`quote` puts a caller's text of any size, such as a key, in the message of an error ([ADR 0007](./docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md)).

The words in these documents have one meaning each. See [GLOSSARY.md](./GLOSSARY.md).

## Use it

```sh
npm install @zukhruf/errors
```

## Brand the errors of a package

Each package declares one scope, private to its module, with its npm name. Each error class that is thrown is a leaf: it gives its `name` as one literal, brands itself in its static block, and has a constructor that takes the facts and writes the message. An error class names one situation with one next step ([ADR 0008](./docs/adr/0008-a-branded-class-has-a-constructor-that-takes-the-facts-and-writes-the-message.md)).

```ts
import { ErrorScope } from '@zukhruf/errors';

const errors = new ErrorScope('@zukhruf/pool');

/** A wait or a call of a Pool after its disposal. .NET's ObjectDisposedException. */
export class DisposedError extends Error {
  override readonly name = 'DisposedError';
  static {
    errors.brand(this, 'DisposedError');
  }
  constructor() {
    super('The pool is disposed: it sends and waits no more. Make a new Pool.');
  }
}
```

The key of `DisposedError` is `Symbol.for('@zukhruf/pool/DisposedError')`. The compiler refuses four mistakes (TS2345 each; the first three by the probe `tsprobe/leaf-checks.ts`, TypeScript 7.0.2, and the last by [src/types.test.ts](./src/types.test.ts), TypeScript 7.1.2):

| Mistake                                                                                                                                                                      | What the compiler says                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The key names another class                                                                                                                                                  | `'"DisposedError"' is not assignable to '"JobFailedError"'`                                                                                                                                                                                              |
| The class has no literal `name` (`name: string`)                                                                                                                             | `'typeof Loose' is not assignable to parameter of type 'never'`                                                                                                                                                                                          |
| The scope is not a scoped npm name (`'pool'`)                                                                                                                                | ``'"pool"' is not assignable to '`@${string}/${string}`'``                                                                                                                                                                                               |
| The constructor has the parameters of `Error`, `AggregateError` or `SuppressedError`: the class inherits it, also through its family, or writes one with the same parameters | `'typeof Loose' is not assignable to type '"This constructor has the parameters of a native error: write one that takes the facts and writes the message. If it does so already, make its optional string required, as in (path: string \| undefined)"'` |

What the last check takes and refuses, by the parameters of the constructor:

| Parameters                                                                                                                                                | Result                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| None written, and neither has its family: the class inherits the constructor of `Error`, `TypeError`, `RangeError`, `AggregateError` or `SuppressedError` | Refused                                                                                                                                                                                                                        |
| None written, and the class extends `DOMException`                                                                                                        | Taken, and no lint rule reports it: `(message?: string, name?: string)` is not compared. Write a constructor there too                                                                                                         |
| `(message?: string, options?: ErrorOptions)` or `(path?: string, options?: ErrorOptions)`                                                                 | Refused: the type is the one of `Error`, whatever the name of the string. When it is a fact, make it required: `(path: string \| undefined, options?: ErrorOptions)` is taken                                                  |
| `()`, `(options?: ErrorOptions)`, `(term: string)`, `(term: string, options: ErrorOptions)`                                                               | Taken                                                                                                                                                                                                                          |
| None written, and the family has a constructor that takes the facts                                                                                       | Taken                                                                                                                                                                                                                          |
| `(message: string)`, required                                                                                                                             | Taken: the compiler sees a string, as `term` is. The lint rule `zukhruf/no-error-message-parameter` reports it ([eslint ADR 0039](../eslint/docs/adr/0039-an-error-class-brands-itself-and-a-leaf-writes-its-own-sentence.md)) |

Two leaves of one package that declare the same literal, in two modules, compile: the compiler checks one call at a time. The lint rule `zukhruf/unique-error-name` reports them (see [Lint rules](#lint-rules)).

Keep the scope in the module, unexported. A package that exports it lets another package brand a class with its keys.

## Brand a family of errors

A class with subclasses is a family: `abstract`, never thrown, with a `name` typed as the union of its leaves' names, branded with `brandFamily` and a key of its own that is none of its leaves' names ([ADR 0005](./docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)). Scott Meyers, _More Effective C++_, Item 33: "Make non-leaf classes abstract."

```ts
const errors = new ErrorScope('@zukhruf/docker');
type EngineName = 'EngineRequestError' | 'ContainerNotFoundError';

export abstract class DockerError extends Error {
  abstract override readonly name: 'ConnectionFailedError' | EngineName;
  static {
    errors.brandFamily(this, 'DockerError');
  }
}
export class ConnectionFailedError extends DockerError {
  override readonly name = 'ConnectionFailedError';
  static {
    errors.brand(this, 'ConnectionFailedError');
  }
  constructor(socket: string, options: ErrorOptions) {
    super(`No Docker engine answers at ${socket}`, options);
  }
}
export abstract class DockerEngineError extends DockerError {
  abstract override readonly name: EngineName;
  static {
    errors.brandFamily(this, 'DockerEngineError');
  }
}
export class EngineRequestError extends DockerEngineError {
  override readonly name = 'EngineRequestError';
  static {
    errors.brand(this, 'EngineRequestError');
  }
  constructor(path: string, status: number) {
    super(`The engine answered ${path} with ${status}`);
  }
}
export class ContainerNotFoundError extends DockerEngineError {
  override readonly name = 'ContainerNotFoundError';
  static {
    errors.brand(this, 'ContainerNotFoundError');
  }
  constructor(id: string) {
    super(`The engine has no container ${id}`);
  }
}
```

An error of any copy is an instance of its leaf and of each family above it, and of no sibling: a `ContainerNotFoundError` of the other copy is an instance of `DockerError`, `DockerEngineError` and `ContainerNotFoundError`, not of `ConnectionFailedError` (probe `tsprobe/tree2-run.ts`, Node 26.14.0). The compiler refuses five mistakes of a hierarchy (probe `tsprobe/tree2-mutated.ts`, TypeScript 7.0.2):

| Mistake                                                   | Code   | What the compiler says                                                                  |
| --------------------------------------------------------- | ------ | --------------------------------------------------------------------------------------- |
| A family is thrown: `new DockerError()`                   | TS2511 | `Cannot create an instance of an abstract class.`                                       |
| A family is keyed by one of its leaves' names             | TS2345 | `'"A"' is not assignable to parameter of type 'never'`                                  |
| A concrete class with a union `name` is branded as a leaf | TS2345 | `'typeof ConcreteFamily' is not assignable to parameter of type 'never'`                |
| A concrete class is branded as a family                   | TS2345 | `'typeof NotAFamily' is not assignable to parameter of type 'never'`                    |
| A leaf's `name` is outside its family's union             | TS2416 | `Property 'name' in type 'Stray' is not assignable to the same property in base type …` |

## Catch an error of a package

```ts
import { DisposedError, JobFailedError } from '@zukhruf/pool';

try {
  await pool.run(job);
} catch (error) {
  if (error instanceof DisposedError) return reopen();
  if (error instanceof JobFailedError) return retry(error);
  throw error;
}
```

`instanceof` is true for an error of any copy and any version of `@zukhruf/pool` that brands the class with the same key, and false for a plain `Error` with the same name. A family catches every leaf below it: `error instanceof DockerEngineError` is true for an `EngineRequestError` and a `ContainerNotFoundError` of any copy.

## Switch over the errors of a package

Each class has a literal `name`, so a union of the classes is a discriminated union, and a `switch` over `name` is exhaustive:

```ts
type PoolError = DisposedError | JobFailedError;

function next(error: PoolError): 'reopen' | 'retry' {
  switch (error.name) {
    case 'DisposedError':
      return 'reopen';
    case 'JobFailedError':
      return 'retry';
  }
}
```

The probe passes with `noImplicitReturns`: the compiler knows that the two cases cover the union. A family's `name` is already this union, so a `switch (error.name)` over a `DockerError` is exhaustive with its three leaves (probe `tsprobe/tree2.ts`). Narrow first with `instanceof`, not with `name`: a plain `Error` can carry any name.

## Say that a person can fix an error

An **operational** error is one where the program is right and the world said no. A person fixes it from its message, so a stack only hides the line that helps. Brand its class with `brandOperational` in place of `brand`. A mistake in the code, such as a call after a disposal, keeps `brand`.

The host calls `report` in its one `catch` and keeps no list of classes. This program runs two stages that fail, one for each kind:

```ts title="read-settings.ts"
import { readFile } from 'node:fs/promises';

import { ErrorScope, report } from '@zukhruf/errors';

const errors = new ErrorScope('@example/settings');

class SettingsMissingError extends Error {
  override readonly name = 'SettingsMissingError';
  static {
    errors.brandOperational(this, 'SettingsMissingError');
  }
  constructor(path: string, options: ErrorOptions) {
    super(`${path} is missing: create it`, options);
  }
}

async function readSettings(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      throw new SettingsMissingError(path, { cause: error });
    }
    throw error;
  }
}

async function callModel(): Promise<string> {
  throw Object.assign(new TypeError('reply.text is undefined'), {
    requestBodyValues: { prompt: 'a private prompt' },
  });
}

const stages = { settings: () => readSettings('settings.json'), callModel };

for (const [name, run] of Object.entries(stages)) {
  try {
    await run();
  } catch (cause) {
    const reported = report(new Error(`${name} failed`, { cause }));
    console.log(
      reported.kind === 'operational' ? reported.message : reported.stack,
    );
  }
}
```

Output (Node 26.15.0; the paths change from machine to machine):

```
settings failed: settings.json is missing: create it
Error: callModel failed
    at file:///tmp/claude-1001/s/872684764860/scratchpad/settings/read-settings.ts:40:29
Caused by: TypeError: reply.text is undefined
    at callModel (file:///tmp/claude-1001/s/872684764860/scratchpad/settings/read-settings.ts:29:23)
    at file:///tmp/claude-1001/s/872684764860/scratchpad/settings/read-settings.ts:38:11
```

The first stage gives one line: the messages from the outside in, down to the first marked error. The `ENOENT` below it does not print. The second gives the stack text of each error, and the prompt in `requestBodyValues` is not in it.

- **The message must be safe to print.** `report` prints no other field of an error, but `message` and `stack` both hold the error's message. A class that wraps the failure of a provider writes its own message, and does not copy a key or a request body into it. The same holds for a wrapper that is not marked, as its message prints too.
- **A secret of a known shape prints as `[redacted]`**, in the message and in the stack text: an API key with the prefix of its provider (`sk-…`, `AIza…`), a value after `api_key:`, `Bearer` or `?key=`, an AWS access key id or a JWT. So a key that a provider's own error repeats does not print. The text of each error is redacted on its own. A value after an `API key` label (8 or more characters, with a digit) or in a `key`, `token` or `sig` query parameter is redacted whatever it is, also a path or a line number. A secret of any other shape prints, such as a password or a long run of letters and digits with no label, which is most often a hash. A package that cuts or stores a foreign text itself calls `redactSecrets` first: a part of a key has no known shape.
- **A library's own message can quote a secret.** `new Headers({ authorization })` with a key that holds a newline throws a `TypeError` whose message quotes the whole value. The part after the newline has no known shape, so `unexpected` prints it. Validate the key where you read it, or wrap the error in a class you own that has its own message and is marked.
- **Any other text of a message prints as it was written.** `report` escapes nothing, so a message can hold newlines and terminal escapes. The class that writes the message keeps them out; a host that needs one line replaces them. Only a text of more than 10,000 characters is cut, and a character that the cut splits prints as `�` (see [What prints of many errors](#what-prints-of-many-errors)).
- **A cause or a member that is no error prints its type only**, such as `Caused by: a value of type string`, as it can be a response body. Only a primitive that is itself thrown prints its text, so a string that you throw must be safe to print too. The text is `String(value)`: `throw 'boom'` gives `Thrown: boom`, and `42`, `true`, `10n`, `null`, `undefined` and `Symbol('q')` give `Thrown: 42`, `Thrown: true`, `Thrown: 10`, `Thrown: null`, `Thrown: undefined` and `Thrown: Symbol(q)`. A thrown object or function gives `Thrown: a value of type object` or `function`.
- **An error with no readable stack prints its name and its message**, such as `TypeError: x is undefined` and then `(no readable stack)`: its `stack` is no string, is empty, or throws when it is read.
- **Do not brand a class of another package.** The mark goes on the prototype, so it changes that class for every user of it. Catch the foreign error, and wrap it in a class you own, as `SettingsMissingError` wraps `ENOENT`.
- **An `AggregateError` or a `SuppressedError` is operational only when it has members and each member is.** One bug among them prints the stack of all. The `cause` of such an error does not decide. A marked subclass of `AggregateError` decides for itself. The members print also when the `AggregateError` has no message: the one below Node's `fetch failed` has none, and only its members say what was refused. An `AggregateError` of another realm, such as a `vm` context, prints its members too, but they do not decide: here it is an error of another class. Of the `errors` array of such a class, only the errors print, and nothing is said of its other values.
- **`unexpected` does not mean a bug.** It means that no class said that a person can fix the error: a raw `ENOENT` is unexpected too.

### What prints of many errors

An error can hold any graph of errors: a retry loop that keeps each failure, two stages that fail for one reason, a cycle. `report` reads the links of each error once to decide and once to print, and its text has a limit:

| Limit                                                                                     | Value  | From                                       |
| ----------------------------------------------------------------------------------------- | ------ | ------------------------------------------ |
| Errors that print, at most; a back-reference counts as one                                | 100    | `maxArrayLength` of Node's `util.inspect`  |
| Links from the thrown error down to an error that prints; an error with no text adds none | 10     | `max_group_depth` of Python's `traceback`  |
| Characters of one error that print, half from its start and half from its end             | 10,000 | `maxStringLength` of Node's `util.inspect` |

So no text is longer than 1,010,000 characters before its secrets are redacted; `[redacted]` is longer than a secret of a few characters. This program prints a retry loop of 3 attempts and the last error of one of 200, where each attempt has the one before it as its cause:

```ts title="retry.ts"
import { ErrorScope, report } from '@zukhruf/errors';

const errors = new ErrorScope('@example/client');

class KeyRefusedError extends Error {
  override readonly name = 'KeyRefusedError';
  static {
    errors.brandOperational(this, 'KeyRefusedError');
  }
  constructor() {
    super('the key is refused');
  }
}

function retry(attempts: number): Error[] {
  const failures: Error[] = [];
  let cause: Error = new KeyRefusedError();
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    cause = new Error(`attempt ${attempt} failed`, { cause });
    failures.push(cause);
  }
  return failures;
}

for (const thrown of [
  new AggregateError(retry(3), 'every attempt failed'),
  retry(200).at(-1),
]) {
  const reported = report(thrown);
  if (reported.kind === 'operational') console.log(reported.message);
}
```

Output (Node 26.15.0):

```
every attempt failed
attempt 1 failed: the key is refused
attempt 2 failed: errors printed above, from "attempt 1 failed"
attempt 3 failed: errors printed above, from "attempt 2 failed"
attempt 200 failed: attempt 199 failed: attempt 198 failed: attempt 197 failed: attempt 196 failed: attempt 195 failed: attempt 194 failed: attempt 193 failed: attempt 192 failed: attempt 191 failed: attempt 190 failed
... 189 more left out
the key is refused
```

- **The second mention of an error is a back-reference**: `errors printed above, from "…"`, with the first line of that error, or of the first error below it that has a message. It says `errors left out above` when the limits left that error out. A marked error prints its message again, as the message is the reason and a back-reference would name it by the same text; each repeat takes one of the 100 places.
- **Where errors are left out, one line says how many**, and the last of them prints after it: the innermost cause is most often the reason. A back-reference that has no room is not counted, as it names no new error.
- **What makes the text `unexpected` is not lost among marked errors.** Where errors are left out, the first unexpected one prints too, and each one after it while there is a place, and the line counts the others. Of 199 marked members and one bug at index 150, the text ends with `... 53 more left out`, the stack of the bug, `... 48 more left out` and the last member; with ten bugs from index 150, the second line is `... 48 more left out, 9 of them unexpected`. A wrapper of a bug is not counted, only the bug.
- **A text of more than 10,000 characters is cut in its middle**, with `... 40 more characters ...` on a line of its own. A stack text has its message first and its outermost frames last, so both stay. The name and the message of an error with no readable stack are cut before they are joined, so a message near V8's longest string (2^29 - 24 characters) prints cut too.
- **The limits do not change the kind.** `report` first decides, from every error. An `AggregateError` of 1,000,000 marked members is operational: its message is its own line, the first 98 members, `... 999901 more left out` and the last member.
- **A getter for `cause`, `errors`, `error` or `suppressed` is not called.** The constructors of the language put a value there. A getter can make a new error at each read, and such a graph has no end. The error then counts as one without that field, so it is `unexpected` unless it is marked. Node's `util.inspect` does not call it either: it prints `[Getter]`.

## Name a caller's text in a message

A message names the thing that failed, such as a key or a file name, and that text can have any size. Put it in the message with `quote`, and keep the whole text on a property of the error ([ADR 0007](./docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md)). This program refuses two uploads, one with a short key and one with a key of 1,000,000 characters:

```ts title="upload.ts"
import { ErrorScope, quote } from '@zukhruf/errors';

const errors = new ErrorScope('@example/uploads');

class UploadRefusedError extends Error {
  override readonly name = 'UploadRefusedError';
  static {
    errors.brandOperational(this, 'UploadRefusedError');
  }
  readonly key: string;
  constructor(key: string) {
    super(`The upload of ${quote(key)} is refused: the disk is full`);
    this.key = key;
  }
}

for (const key of ['orders', 'k'.repeat(1_000_000)]) {
  const error = new UploadRefusedError(key);
  console.log(error.message);
  console.log(`the key has ${error.key.length} characters`);
}
```

Output (Node 26.15.0):

```
The upload of "orders" is refused: the disk is full
the key has 6 characters
The upload of "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk"... is refused: the disk is full
the key has 1000000 characters
```

- **A text of at most 128 characters is quoted whole**, as `JSON.stringify` writes it. A longer one keeps its first 128, and `...` after the closing quote says that it is cut. The count is `text.length`, in UTF-16 code units, so an emoji counts as two or more.
- **`quote` hides no secret.** Do not put a text that can be one in a message: `report` redacts only a secret of a known shape.

## Send an error to another thread

No brand crosses a thread. `structuredClone` and `postMessage` turn an error of a custom class into a plain `Error`: the name becomes `Error`, own fields are dropped and symbol keys never cross (survey, Node 26.14.0). [@zukhruf/rpc](../rpc/README.md) sends an error as data and rebuilds it from a list of classes with `Reflect.construct`, without its constructor ([rpc ADR 0002](../rpc/docs/adr/0002-an-error-crosses-as-data-and-is-rebuilt-from-a-list-of-classes-without-its-constructor.md)). The key is on the prototype, so the rebuilt error is an instance of the class of every copy (probe `brandprobe/run.ts`: `proto rebuilt w/o ctor true`). The mark of `brandOperational` is on the prototype too, so it goes and comes back in the same way: a plain clone of an operational error is `unexpected`.

An error that a worker thread does not catch reaches the parent in the `error` event as no real error: Node gives an object with the prototype of the native class and the fields of the error, for which `Error.isError` and `util.types.isNativeError` are false and `instanceof Error` is true (probe, Node 26.15.0). `report` prints its stack text, its causes and its members. The class is lost, so it is `unexpected`.

## API

```ts
export type AnyErrorClass = abstract new (...args: never[]) => Error;
export type ErrorNameOf<C extends AnyErrorClass> = InstanceType<C>['name'];
/** One literal name: not string, not a union. */
export type IsOneLiteral<N extends string, U = N> = string extends N
  ? false
  : N extends unknown
    ? [U] extends [N]
      ? true
      : false
    : never;
/** The text that the compiler shows for a class whose constructor has the parameters of `Error`, `AggregateError` or `SuppressedError`, and `unknown` for any other. */
export type WritesItsMessage<C extends AnyErrorClass> =
  ConstructorParameters<C> extends Extract<
    | ConstructorParameters<ErrorConstructor | AggregateErrorConstructor>
    | [error: unknown, suppressed: unknown, message?: string | undefined],
    ConstructorParameters<C>
  >
    ? 'This constructor has the parameters of a native error: write one that takes the facts and writes the message. If it does so already, make its optional string required, as in (path: string | undefined)'
    : unknown;
export type ConcreteClass = new (...args: never[]) => unknown;

/** The errors of one package. Keys are '<package>/<name>'. */
export class ErrorScope<const P extends `@${string}/${string}`> {
  constructor(pkg: P);
  /**
   * Brands a leaf: a concrete class with one literal `name`, which is its key.
   * Makes `instanceof errorClass` recognize an error of any copy of the
   * package, and an error rebuilt without its constructor.
   */
  brand<const C extends AnyErrorClass>(
    errorClass: C &
      (C extends ConcreteClass ? unknown : never) &
      (IsOneLiteral<ErrorNameOf<C>> extends true ? unknown : never) &
      WritesItsMessage<C>,
    name: NoInfer<ErrorNameOf<C>>,
  ): void;
  /**
   * Brands a leaf as `brand` does, and marks it as operational: the program is
   * right, and a person can fix what stopped it (no key, no file, a refused
   * call). `report` gives the message of such an error, so the message must
   * hold no secret.
   */
  brandOperational<const C extends AnyErrorClass>(
    errorClass: C &
      (C extends ConcreteClass ? unknown : never) &
      (IsOneLiteral<ErrorNameOf<C>> extends true ? unknown : never) &
      WritesItsMessage<C>,
    name: NoInfer<ErrorNameOf<C>>,
  ): void;
  /**
   * Brands a family: an abstract class whose `name` is the union of its
   * leaves' names. Its key is `name`, which is none of its leaves' names.
   */
  brandFamily<const C extends AnyErrorClass, const K extends string>(
    familyClass: C &
      (C extends ConcreteClass ? never : unknown) &
      (string extends ErrorNameOf<C> ? never : unknown),
    name: K & (K extends ErrorNameOf<C> ? never : unknown),
  ): void;
}

/**
 * Quotes a caller's text, such as a key or a name, for the message of an error.
 * A text of more than 128 characters keeps its first 128, and `...` after the
 * closing quote says that it is cut. The error keeps the whole text on a property.
 */
export function quote(text: string): string;

/**
 * Replaces each secret of a known shape, such as an API key, by `[redacted]`.
 * A secret of any other shape stays. Redact a text before you cut it: a part of
 * a secret has no known shape.
 */
export function redactSecrets(text: string): string;

/** What a host may print of a thrown value. */
export type ErrorReport =
  | { readonly kind: 'operational'; readonly message: string }
  | { readonly kind: 'unexpected'; readonly stack: string };

/**
 * Turns any thrown value into what a host may print, and never throws.
 * `operational`: the messages from the outside in, down to the first error of a
 * class that `brandOperational` marked. `unexpected`: the stack text of the
 * error and of each error below it. No other field of an error is in either. A
 * cause or a member that is no error gives its type only; a primitive that is
 * itself thrown gives its text. A secret of a known shape prints as
 * `[redacted]`, as `redactSecrets` gives it. The text is bounded: at most 100
 * errors print, to 10 links down and 10000 characters of one error, and it says
 * how much it left out. The limits do not change the kind.
 */
export function report(error: unknown): ErrorReport;
```

### Each call and what it does

| Call                                                         | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new ErrorScope('@zukhruf/pool')`                            | Keeps the package name. Nothing global changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `errors.brand(this, 'DisposedError')`                        | Defines `Symbol.for('@zukhruf/pool/DisposedError')` on `DisposedError.prototype` with the value `true`, and defines `DisposedError[Symbol.hasInstance]`. Both are non-writable and non-configurable. `name` is left to the class.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `errors.brandOperational(this, 'KeyMissingError')`           | The same as `brand`, and defines the mark `Symbol.for('@zukhruf/errors/operational')` on the same prototype, with the value `true`, non-writable and non-configurable. Every copy of this package reads the same mark, and a subclass with no brand of its own inherits it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `report(error)`                                              | Decides first: walks `cause` from the outside in, and the members at an unmarked `AggregateError` or `SuppressedError`, and reads `message` and the mark of each error once. Then prints: walks the errors again, each once, and gives the message or the `stack` of at most 100 (see [What prints of many errors](#what-prints-of-many-errors)). A read that throws counts as no value, so `report` does not throw. A value is an error when `Error.isError` is true for it, or when it inherits from `Error` and has a string `stack`, as the uncaught error of a worker thread. A thrown value that is no error gives `Thrown: ` and its text, or only its type when it is an object. A cause or a member that is no error gives only its type. Each text is redacted as `redactSecrets` does, before it is cut. |
| `quote(key)`                                                 | Cuts the text to its first 128 characters, gives that to `JSON.stringify`, and adds `...` after the closing quote when it cut. The result has at most 773 characters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `redactSecrets(text)`                                        | Replaces each match of seven shapes, joined in one pattern, by `[redacted]`. A label before a secret, such as `api_key:`, stays. The shapes are after LiteLLM's ([copied code](./docs/copied-code.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `errors.brandFamily(this, 'DockerError')`                    | The same as `brand`, with the key `Symbol.for('@zukhruf/docker/DockerError')`. The key is on the family's prototype, so every leaf below it carries it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `value instanceof DisposedError`                             | `Error.isError(value) && value[key] === true`. The key is read through the prototype chain, so an error of a leaf passes the check of each family above it ([ADR 0004](./docs/adr/0004-the-instanceof-check-holds-only-for-a-real-error-by-error-is-error.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `value instanceof Unbranded`                                 | A class with no brand of its own inherits the `Symbol.hasInstance` of its base. With `this` not the branded class, the check is the prototype chain: `Unbranded.prototype` is in the chain of `value`. This is Temporal's fallback. Every thrown class is a branded leaf, but TypeScript has no `final`, so a class that extends a leaf and keeps its name compiles; `zukhruf/no-leaf-error-subclass` reports it (see [Lint rules](#lint-rules)).                                                                                                                                                                                                                                                                                                                                                                   |
| `errors.brand(this, 'DisposedError')` for a second class     | The same as the first brand: the key goes on the second class's prototype, and the class gets its own `Symbol.hasInstance`. The scope keeps no names. See [Errors](#errors).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `errors.brand(DisposedError, 'DisposedError')` a second time | `Object.defineProperty` throws the runtime's `TypeError`, `Cannot redefine property: Symbol(Symbol.hasInstance)`: the property is non-configurable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Errors

`brand`, `brandOperational` and `brandFamily` throw no error class of the package. The scope keeps no names, so a second brand of one name brands the new class as the first ([ADR 0002](./docs/adr/0002-each-package-declares-one-private-error-scope-and-the-key-is-the-package-and-the-literal-name-of-the-class.md), changed 2026-12-18). The scope cannot tell two cases apart:

- **The same module evaluated again** while the module of its scope is not: a test that imports one module under a second URL (`?copy`), or hot module reload of an edited file of error classes. This is legal, and the errors of each evaluation are instances of the other's class.
- **Two classes with one name**, such as two leaves in two modules of one package that declare the same literal. This is a bug: each class answers `instanceof` for the other's errors. The compiler cannot see it, since it checks one call at a time. The lint rule `zukhruf/unique-error-name` reports it (see [Lint rules](#lint-rules)).

One class branded twice throws the runtime's `TypeError`, `Cannot redefine property: Symbol(Symbol.hasInstance)`, because its `Symbol.hasInstance` is non-configurable.

## The same concepts in other systems

| Concept                                       | Other systems                                                                                                                                                                                                                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An error's own identity                       | Go: a type defines `Is(error) bool`, and `errors.Is`/`errors.As` ask it; .NET: `catch (T e)` matches `T` and its derived types, and a filter `when (cond)` runs before the unwind                                                                                                                   |
| `Symbol.for` + `hasInstance` on the prototype | Temporal `SymbolBasedInstanceOfError` (`type-helpers.ts` 193-245, a decorator); rushstack `TypeUuid` ("version-independent instanceof"); Piscina `PiscinaError` (on the base only); undici's errors (root ADR 0011)                                                                                 |
| `Symbol.for` key on the instance              | LangChain.js `createNamespace('langchain').sub('error').brand(Base)` (a mixin with an own field); `@portable/errors` (an own array of kinds, set in the constructor)                                                                                                                                |
| A string identity                             | Node core: a `code` field per error (`makeNodeErrorWithCode`), "Use `error.code` to identify an error"; Effect 4 `Data.TaggedError(tag)` with `_tag` and `Effect.catchTag`; TC39 Error `code` property (stage 2)                                                                                    |
| An operational error                          | Bluebird `OperationalError` (a key on the error); Python DB-API (PEP 249) `OperationalError`: "not necessarily under the control of the programmer"; the "operational vs programmer errors" of Node practice; clipanion and oclif (a field on the error decides if the CLI prints the message only) |
| `report`                                      | Go `errors.As` (the first match from the outside); VError `fullStack` (the stack, then `caused by: ` for each cause); cargo (a bug anywhere in the chain shows); Node `util.inspect` and Python `traceback` (a limit, and a line that says how much more there is)                                  |
| `quote`                                       | Node `ERR_INVALID_ARG_VALUE` (128 characters, then `...`); Go `%.40q` (cuts the input, then quotes); Postgres, a failing row (64 bytes of a field, then `...`)                                                                                                                                      |
| `redactSecrets`                               | LiteLLM `secret_redaction.py`, a filter on each log record; Codex `redact_secrets`; npm `@npmcli/redact`, on every line and on `err.stack`; the secret masker of the GitHub Actions runner                                                                                                          |
| Error from a non-error                        | `Error.isError` (ES2026, TC39 stage 4); Node `util.types.isNativeError` (`util.isNativeError` is gone in Node 26)                                                                                                                                                                                   |

The libraries that solve cross-copy `instanceof` agree on `Symbol.for` with `Symbol.hasInstance`, and split on where the key lives. The prototype wins here because @zukhruf/rpc rebuilds an error without its constructor ([ADR 0001](./docs/adr/0001-an-error-is-recognized-across-copies-by-a-symbol-for-key-on-its-prototype.md)).

## Why no npm package was used

| Package            | Why it fails                                                                                                                                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@portable/errors` | Its `BaseError` stores the kinds as an own property in its constructor (the `BaseError` class of `src/errors.ts`), so an error that @zukhruf/rpc rebuilds without its constructor is not recognized (probed with the same shape). Ezz ruled it out on 2026-12-18. It also needs its base class (ADR 0003). |
| `@-xun/error`      | 114 downloads a week, and it brings `core-js`.                                                                                                                                                                                                                                                             |
| `better-result`    | `static is(e)` is plain `instanceof`, so not safe across copies.                                                                                                                                                                                                                                           |
| neverthrow, errore | Errors as returned values: another concern. zukhruf throws classes.                                                                                                                                                                                                                                        |

For `redactSecrets` (npm search and probes of 2026-12-26, #11324). Each would also be the first dependency of a package that every zukhruf package can import.

| Package                                               | Why it fails                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `evlog` 2.41.0                                        | Its shapes are private to its logger, and they lack `gsk_`, `AIza` and a plain `sk-`. |
| `@visulima/redact` 5.0.0                              | Its standard rules replace `index.js:391:12` of a stack frame by `<URL>` (probed).    |
| `@npmcli/redact` 5.0.0                                | It leaves an `sk-` key, and masks a UUID (probed).                                    |
| `@secretlint/secretlint-rule-preset-recommend` 13.1.0 | A rule set of a linter, which needs `@secretlint/core`.                               |
| `@arcjet/redact` 1.17.0                               | It needs a WebAssembly package.                                                       |
| `redact-pii` 3.4.0                                    | It brings `lodash` and `@google-cloud/dlp`.                                           |

## Who uses it

These were the three copies of the knowledge (strike 3). All three have moved onto the package.

| Consumer                                                                                                | Today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Record        |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `@zukhruf/pool`                                                                                         | Moved: one module-private `new ErrorScope('@zukhruf/pool')` in `src/errors.ts`, which `src/pool-warning.ts` imports; each of 7 classes brands itself in its static block, with the keys of before, `@zukhruf/pool/<Name>` (zukhruf aa001d0d). Pool ADR 0027 has a status note, which also names `WorkerUnavailableError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | #9238         |
| capricious `@capricious/cli`, `stages`, `declarations`, `assessor`, `run`, `datasets` and `collections` | Moved: each package has its own `new ErrorScope('@capricious/<package>')`, which it does not export. The errors of `cli` are about the stages that `plan --check` finds stale or blocked (capricious 3e4490e), and about a project with no `@capricious/datasets` whose command can start (capricious 9f01d83). Those of `stages`, the engine, are about a stage that cannot run or a file that it cannot read (capricious 3191bc0, ef02fc2). Those of `declarations` are about loading what a root declares: its declarations, the name that a caller asks for, its repository and its test collection (capricious 60bd889, 76d670c). Those of `assessor` are about a judgments file that it cannot read and people's grades that the judge cannot give (capricious ec336f2). Those of `run` are about failed queries, a query's own document in its answer (capricious 62aab80) and a system that cannot run (capricious effb40b). Those of `datasets` are about a declaration, a warehouse, a refresh or a release lock that a build cannot use, a release that its checks refuse, a trial server that does not start (capricious b2fb846), and a publish that is refused or fails (capricious d2548a9); its own bin, `capricious-datasets`, prints them by `report` (capricious 59f3684). Those of `collections` are about data of a test collection that it refuses (capricious 2d19999) and a slice that holds no query to score (capricious e08f05b). `cli` and `datasets` each have one more, about a wrong command line. Each class that is thrown brands itself in its static block by `brandOperational`, and each family, such as `RefusedCollectionError` and `InvalidDeclaration`, by `brandFamily`. The `capricious` bin has no list of these classes: it prints each by `report`, except declarations that do not load, which it groups itself (`failure` in `packages/cli/src/commands.ts`, capricious fc273b1, 9f01d83), and an empty slice, which `stages` catches and gives as a result (`packages/stages/src/declared-slice.ts`, capricious 8d11ddb). The copied-code ledger dropped the brand's entry | #9239, #10155 |
| deepagents text2sql                                                                                     | Moved: `UnreadableSql` is branded by `new ErrorScope('@deepagents/text2sql')` (deepagents 5f5a30fe), so its key is on the prototype and an error rebuilt by rpc is recognized                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | #9240         |

The three have only leaves: no branded class of theirs has a subclass, so the families of ADR 0005 change nothing for them.

`@zukhruf/compose-stack` uses the package from its first version (b134e42f8, #6585): one module-private `new ErrorScope('@zukhruf/compose-stack')` in `src/errors.ts` brands `ComposeStackStartError` and `ComposeCommandError`, two leaves.

Each error class of a package of zukhruf that has an `ErrorScope` has a brand, and the lint rule `zukhruf/require-error-brand` holds that (#12040). A person can fix what stopped the program in these, so they are operational (#10165):

- `@zukhruf/incremental`: `LockFileError` and `PipelineBusyError`, and `DiskNameError` and `FileIdentityError` (1f8ce5e37, #10207).
- `@zukhruf/process`: `ExitError`, `OutputCutError`, `ProgramNotFoundError` and `ProgramNotExecutableError`.
- `@zukhruf/fs`: `FileNotFoundError`, `NetworkDirectoryError` and `UnexpectedEndOfFileError` (e302cbcdb, #8994).
- `@zukhruf/launchd`: `LaunchdUnavailableError` (010b7290f, #10419).
- `@zukhruf/batch`: `BatchMismatchError`, `UnknownStartError`, `UnknownPriceError` and `NoRouteStartedError` (f165ff193, #10151).
- `@zukhruf/journal`: `CorruptJournalError` (#10773).
- `@zukhruf/evals`: each leaf of the family `RefusedDataError` (ff6188d88, #10865), and `UnscoredAnswerError`.
- `@zukhruf/hugging-face`: each leaf of the family `RefusedCardError` (e114b9c96).
- `@zukhruf/retrieval`: `ModelUnavailableError` (#6629).

The last two of `@zukhruf/process` are leaves of its family `StartError` (`brandFamily`), whose other leaves, `WorkingDirectoryError` and `SpawnRefusedError`, are branded and not operational (c7d9507b5).

`@zukhruf/systemd` uses it too (2a5df6b5f, #10186): one module-private `new ErrorScope('@zukhruf/systemd')` in `src/errors.ts` brands two families and 15 leaves, each leaf operational. The family `SystemdError` has each error of the package. The family `ProgramError`, which extends it, has the five leaves for a program of systemd that exited with a code that is not 0: `ProgramFailedError`, `UnitNotFoundError`, `UnitRefusedError`, `UnitMaskedError` and `ManagerUnavailableError`. The other ten are `UnitLinkedError`, `DropInLinkedError`, `UnitShadowedError`, `DropInShadowedError`, `CallerUnitError`, `ProcessesNotMovedError`, `ClientSideInstallError`, `PermissionDeniedError`, `SystemdUnavailableError` and `InvalidExpressionError`.

`@zukhruf/lease` uses `quote` for the subject in the message of `LeaseLostError` (#10914). The class has no brand.

`@zukhruf/model-middleware` uses `quote` for the refused table name in the message of the `TypeError` of `new ModelCacheStore` (#10925). It is the `TypeError` of JavaScript, so it has no brand.

`@zukhruf/model-middleware` uses `redactSecrets` for the provider's words in the message of `ModelCallError` (#11324). It then redacts a bare run of 32 or more letters and digits itself, which is a key in a provider's words and a hash in a stack text.

`@zukhruf/launchd` uses `quote` for the refused label in the message of the `RangeError` of `install()` and `service()` (#10925). It is the `RangeError` of JavaScript, so it has no brand.

`@zukhruf/single-flight` uses `quote` for the key in the messages of `FlightFailedError` and `FlightInterruptedError` (#10914). The classes have no brand. The `cause` of a `FlightFailedError` is the error of the leader, so `report` prints it after `Caused by:` (#10937).

`@zukhruf/sqlite-open` uses `quote` in the messages of `UnavailableError`, `MissingError` and `DeniedError`, for a text of more than 32,767 characters, which is longer than any path (#10925). A shorter path is whole in the message, because its end is the file name. The classes have no brand.

`@zukhruf/mutex` uses `quote` for the key in the messages of `GrantFailedError` and `CoordinatorUnavailableError`, and in eight messages of a plain `Error` (#10914). The classes have no brand. The `cause` of a `GrantFailedError` is an `Error` with the message of the token source's error, so `report` prints it after `Caused by:` (#10937).

`@zukhruf/schema-drift` uses `quote` for the refused name in the message of the `RangeError` of `new SqlServerDeclaration` (#10982). It is the `RangeError` of JavaScript, so it has no brand.

`@zukhruf/hugging-face` uses `quote` for each name that a card or a folder gives it (#11604): a config, a split, a path and the name of an alias in the message of a leaf of `RefusedCardError`, and a config, a split, a pattern, a `data_dir` and each file in the `message` of a `DataFilesProblem`, which is a value and no error.

`@zukhruf/nx` uses `quote` in the two lines that the script of its `dataset` target writes itself, on stderr: for a config that declares no `data_files`, and for a data file that no split names (#11604). They are lines of a check and no errors.

The error classes of the packages with no `ErrorScope` are backlog #6274, which Ezz parked on 2026-11-28. It is not part of this package's first release. Docker is the first tree among them: it throws `DockerError` and `DockerEngineError` themselves today (`container-process.ts`, `containers.ts` and `multiplexed-stream.ts` throw `DockerError`; `engine-client.ts`, `progress.ts` and `build-progress.ts` throw `DockerEngineError`). When docker moves, each becomes a family, and the cases it threw get a new leaf, such as `EngineRequestError`.

## Layer

The package imports nothing, so it is a base package, `std:base` ([root ADR 0001](../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md)). Root ADR 0001's layer table lists it in the `std:base` row.

## Scope

| Now (first release)                                                                                                                                        | Later                                                                                                                                       | Never                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `ErrorScope`, `brand`, `brandOperational`, `brandFamily`, `report`, `quote` and `redactSecrets`; pool, capricious cli and deepagents text2sql move onto it | `errors.as(error, Class)` that walks `cause`, `AggregateError.errors` and `SuppressedError`, as Go's `errors.As`, at a counted third caller | A base class of this package, a mixin or a class factory (ADR 0003)                                       |
| The 39 requirement rows and pool ADR 0027's 11 mutations, as tests; the four `@zukhruf/eslint` rules of [Lint rules](#lint-rules)                          |                                                                                                                                             | A decorator (ADR 0003); a thrown class with subclasses, or a concrete base with a union `name` (ADR 0005) |
|                                                                                                                                                            | TC39's Error `code` (`new Error(m, { code })`) once it is stage 4 and in V8                                                                 | A key set on the instance (ADR 0001)                                                                      |
|                                                                                                                                                            | Every other zukhruf error class (#6274), when Ezz unparks it                                                                                | A fixed `value is Base` predicate on `Symbol.hasInstance`: it narrows `instanceof Sub` to `Base`          |
|                                                                                                                                                            |                                                                                                                                             | A brand that survives `structuredClone`: symbols do not cross; @zukhruf/rpc owns that                     |

## Requirements

The tests of the code step, one row each. Rows 1 to 12 are from the survey of 2026-12-18 and pool ADR 0027's Confirmation; rows 13 to 18 are from Ezz's rulings of 2026-12-18 on families and on a second brand of one name (#9238).

1. An error built by a second module record of the same file (`import(url + '?copy')`) is an instance of the first copy's class.
2. An error is an instance of no other branded class: each class has its own key.
3. A plain `Error` with the same name, message and fields is not an instance.
4. An error of a leaf is an instance of the leaf and of each family above it; an error of a leaf is not an instance of a class that is not branded and is not in its chain; a leaf is recognized across copies.
5. `undefined`, `null`, a string and a number are not instances, and the check does not throw.
6. An error rebuilt with `Reflect.construct(nativeBase, [message], Class)`, without its constructor (rpc ADR 0002), is an instance.
7. `Object.create(Class.prototype)` is not an instance: it has no `[[ErrorData]]`.
8. The source runs under Node's type stripping and `erasableSyntaxOnly`: no decorator, enum or parameter property.
9. The key is `<package>/<name>`, the same in every version that keeps the name ([ADR 0002](./docs/adr/0002-each-package-declares-one-private-error-scope-and-the-key-is-the-package-and-the-literal-name-of-the-class.md)).
10. A leaf or a family extends `Error`, any native error or its own family, with no base of this package.
11. `instanceof` narrows to the exact class in TypeScript, a leaf and a family alike.
12. An instance from another realm (a `vm` context) with the same key is recognized.
13. An error of a leaf of a second copy is an instance of each family above it and of its leaf in the first copy, and of no sibling leaf: a `ContainerNotFoundError` is a `DockerError`, a `DockerEngineError` and a `ContainerNotFoundError`, not a `ConnectionFailedError`; an `EngineRequestError` is not a `ContainerNotFoundError` ([ADR 0005](./docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)).
14. A family cannot be constructed: `new DockerError()` is TS2511 (a type test).
15. `brand` refuses an abstract class and a concrete class whose `name` is `string` or a union; `brandFamily` refuses a concrete class and a key that is one of its leaves' names: TS2345 each (type tests).
16. A leaf whose `name` is outside its family's union is TS2416 (a type test).
17. A second brand of one class throws the runtime's `TypeError: Cannot redefine property: Symbol(Symbol.hasInstance)`.
18. A module of errors evaluated again (`import(url + '?copy')`) while the module of its scope is not loads without an error, and an error of either evaluation is an instance of the other's class; the key is non-writable and non-configurable on each prototype.

Rows 19 to 35 are from the design review of 2026-12-24 ([ADR 0006](./docs/adr/0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md), #10149).

19. The first marked error from the outside decides, and the messages join with `: ` down to it; the message of an unmarked wrapper prints, also of a `TypeError`.
20. An unmarked `AggregateError` or `SuppressedError` is operational only when it has members and each is; its own cause does not decide. Its members print also when it has no message.
21. `report` gives no field of an error but its message or its stack text, each as it was written but for a secret of a known shape. A cause or a member that is no error gives its type only, also a string; a thrown primitive gives its text. An error whose `stack` is no string gives its name and its message.
22. `report` does not throw, and ends on a cycle: a plain object, a string, `null`, a revoked proxy, an error whose fields throw when they are read, an error that makes a new cause at each read, a chain of 100000 causes, 100000 nested `AggregateError`s, the `SuppressedError`s of 100000 disposers that throw, a cycle through members and causes, and a message of 2^29 - 29 characters, which is cut and not joined to its name first.
23. The mark holds across two copies of this package, for an unbranded subclass and with a native base such as `RangeError`; it does not reach a family or a sibling.
24. A structured clone of an operational error is `unexpected`, and prints its stack text and the one of its cause.
25. `brandOperational` refuses what `brand` refuses, and an `ErrorReport` holds a message or a stack, never both (type tests).
26. For any graph, each link is read at most once to decide and once to print. Random graphs of 1,000, 10,000 and 100,000 errors, with shared errors and cycles, hold to it.
27. No text with no secret is longer than 1,010,000 characters, also for 99 messages of 10,000,000 characters each.
28. Each error of an unexpected graph prints once or is counted in a `more left out` line, and the last error of each run that is left out prints.
29. The kind is the one of the rule for every graph, whatever prints: a graph of 1,000,000 marked members is operational, and one more member that is a bug makes it unexpected.
30. A second mention of an error is a back-reference that names it, and says if it printed or was left out; a marked error prints its message again, within the limit of 100. An error with no message is named by the first message below it.
31. One bug among 1,000 marked members prints at each of the 1,001 positions, and also below the depth limit. A `more left out` line counts the unexpected ones that do not print, and an error below a marked one is none of them.
32. The uncaught error of a worker thread, an error of another `vm` context and a structured clone each print their stack text and the one of their cause.
33. An `AggregateError` of another realm prints its members; of the `errors` array of another class, only the errors print.
34. A getter for `cause`, `errors`, `error` or `suppressed` is never called.
35. A cut text keeps its start and its end, says on a line of its own how much is cut, and is well formed. The text of one error is cut once, so the count is the true one.

Rows 36 to 39 are from the research of 2026-12-25 on a key in a message ([ADR 0007](./docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md), #10914).

36. `quote` gives a text of at most 128 characters as `JSON.stringify` does, also an empty one and one with a quote character or a backslash.
37. `quote` keeps the first 128 characters of a longer text, with `...` after the closing quote.
38. The result of `quote` is well formed when the limit splits a surrogate pair, no escape is cut, and it has at most 773 characters.
39. `quote` of a flat text of 256 MiB gives the cut text, and the process goes on.

Rows 40 to 43 are from the research of 2026-12-26 on an API key in a provider's message ([ADR 0006](./docs/adr/0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md), #11324).

40. `redactSecrets` replaces a secret of each of the seven shapes by `[redacted]` and keeps the text around it. A label counts in any case, and the prefix of a provider only in its own.
41. `report` prints no API key of a known shape: not of the thrown error, a cause, a member, an error with no readable stack, a back-reference or a thrown string, and not in an operational message.
42. No part of an API key of at most 5,000 characters prints when it stands across the cut of a long text, at either end.
43. A text with no secret prints as it was written, also one with a git commit, a sha256, a UUID, base64 or a long class name.

Row 44 is from [ADR 0008](./docs/adr/0008-a-branded-class-has-a-constructor-that-takes-the-facts-and-writes-the-message.md).

44. `brand` and `brandOperational` refuse a class that inherits the constructor of `Error`, `TypeError`, `RangeError`, `AggregateError` or `SuppressedError`, also through its family, and `brand` refuses one that writes a constructor with the parameters of `Error`: TS2345 each. They take a constructor with no parameters, with only options, with a fact, and with a fact and options, and a subclass of `AggregateError` or `SuppressedError` that writes its message (type tests).

## Lint rules

The compiler checks one call at a time, so six states pass it. Six rules of [@zukhruf/eslint](../eslint/README.md) report them, in its `base` config, for every file but tests, `src/testing` and fixtures ([eslint ADR 0023](../eslint/docs/adr/0023-the-error-scope-rules-read-the-program-of-the-linted-file.md) and [ADR 0039](../eslint/docs/adr/0039-an-error-class-brands-itself-and-a-leaf-writes-its-own-sentence.md)). Ezz approved shipping the first four with this package on 2026-12-18.

| Rule                                 | What it reports                                                                                                                                                                                                                                                                                           | What it does not see                                                                                                                                                                  |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zukhruf/no-leaf-error-subclass`     | A class that `extends` a leaf, branded with `brand` or `brandOperational`. TypeScript has no `final`, so it compiles when it keeps the leaf's `name` (any other literal is TS2416, probe `tsprobe/leaf-sub.ts`); unbranded, it is an instance of the leaf and its own `instanceof` is the prototype chain | A leaf that only a `.d.ts` declares, such as one of a package installed from npm: the declaration has no static block. A workspace that resolves its packages to their source is read |
| `zukhruf/one-error-scope`            | A second `new ErrorScope(…)` in one package, with the file and line of the first: the package declares its prefix once, in the one literal that `zukhruf/no-foreign-error-scope` checks                                                                                                                   | A scope in a file of another TypeScript program: the rule counts the files of the linted file's program                                                                               |
| `zukhruf/no-foreign-error-scope`     | A scope whose package is not the `name` of the nearest `package.json` with a name, or is not a string literal                                                                                                                                                                                             |                                                                                                                                                                                       |
| `zukhruf/unique-error-name`          | Two `brand`, `brandOperational` or `brandFamily` calls with one name in one package: two classes then answer `instanceof` for each other's errors. The scope cannot refuse it at run time, since a module evaluated again brands the same name legally                                                    | A brand in a file of another TypeScript program, or in a test, `src/testing` or a fixture: a test that imports a module again (`?copy`) brands its names again, legally               |
| `zukhruf/require-error-brand`        | A class that extends `Error`, directly or through other classes, with no brand in a static block, in a package that constructs an `ErrorScope`. An ambient class, such as one in a `.d.ts` or a `declare module`, passes: it can have no static block                                                     | A scope in a file of another TypeScript program                                                                                                                                       |
| `zukhruf/no-error-message-parameter` | The constructor of a leaf that hands one of its own parameters to `super()` as the message, as it is or as one branch of a condition                                                                                                                                                                      | A class with no constructor, a member such as `options.message`, and a parameter that only chooses between sentences                                                                  |

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-an-error-is-recognized-across-copies-by-a-symbol-for-key-on-its-prototype.md): an error is recognized across copies by a `Symbol.for` key on its prototype.
- [ADR 0002](./docs/adr/0002-each-package-declares-one-private-error-scope-and-the-key-is-the-package-and-the-literal-name-of-the-class.md): each package declares one private error scope, and the key is the package and the literal name of the class.
- [ADR 0003](./docs/adr/0003-a-class-is-branded-by-a-call-in-its-static-block-with-no-base-class-mixin-or-decorator.md): a class is branded by a call in its static block, with no base class, mixin or decorator.
- [ADR 0004](./docs/adr/0004-the-instanceof-check-holds-only-for-a-real-error-by-error-is-error.md): the `instanceof` check holds only for a real error, by `Error.isError`.
- [ADR 0005](./docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md): a class with subclasses is an abstract family, and only a leaf is thrown.
- [ADR 0006](./docs/adr/0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md): a class says that a person can fix its error, and `report` gives a host the message or the stack text.
- [ADR 0007](./docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md): an error names a caller's text by `quote`, which keeps its first 128 characters.
- [ADR 0008](./docs/adr/0008-a-branded-class-has-a-constructor-that-takes-the-facts-and-writes-the-message.md): a branded class has a constructor that takes the facts and writes the message.

**Records**

- [Copied code](./docs/copied-code.md): the shapes of a secret, after LiteLLM.
