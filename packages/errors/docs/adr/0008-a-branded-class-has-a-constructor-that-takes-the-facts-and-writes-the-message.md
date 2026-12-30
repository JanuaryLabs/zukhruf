# A branded class has a constructor that takes the facts and writes the message

Status: Accepted 2026-12-30.

Decision-makers: Ezz, on the principle, on 2026-12-30: "An error class names one situation with one next step, and writes its own sentence." The zukhruf session of that day chose the check.

A class with only a `name` and a brand inherits the constructor of `Error`, `(message?: string, options?: ErrorOptions)`. Each place that throws it then writes a sentence of its own. One class comes to stand for several situations, the sentences drift apart, and code that catches the error must read the text to know the next step. `new SomeError()` with no message compiles too.

Such a class has no `super()` call, so the lint rule `zukhruf/no-error-message-parameter` has nothing to report on it ([eslint ADR 0039](../../../eslint/docs/adr/0039-an-error-class-brands-itself-and-a-leaf-writes-its-own-sentence.md)). The brand is a call that each thrown class makes, so the compiler can refuse the class there.

## Decision

`brand` and `brandOperational` refuse a class whose constructor has the parameters of `Error`, `AggregateError` or `SuppressedError`. The exported type `WritesItsMessage<C>` compares them, and gives a text in place of `never`, because the compiler prints it:

```
Argument of type 'typeof SettingsMissingError' is not assignable to parameter of type 'typeof SettingsMissingError & "This constructor has the parameters of a native error: write one that takes the facts and writes the message. If it does so already, make its optional string required, as in (path: string | undefined)"'.
```

The constructor takes facts, never a finished message:

```ts
class SettingsMissingError extends Error {
  override readonly name = 'SettingsMissingError';
  static {
    errors.brandOperational(this, 'SettingsMissingError');
  }
  constructor(path: string, options: ErrorOptions) {
    super(`${path} is missing: create it`, options);
  }
}
```

| Shape of the class                                                                                                                          | Result                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| No constructor, and `Error`, `TypeError`, `RangeError`, `AggregateError` or `SuppressedError` as the base                                   | Refused                                                        |
| No constructor, and a family that has none                                                                                                  | Refused                                                        |
| A constructor `(message?: string, options?: ErrorOptions)`, also with a fact such as `path` as the optional string                          | Refused: its type is the one of `Error`                        |
| A constructor `(path: string \| undefined, options?: ErrorOptions)`                                                                         | Taken                                                          |
| `()`, `(options?: ErrorOptions)`, `(term: string)`, `(term: string, options: ErrorOptions)`                                                 | Taken                                                          |
| A subclass of `AggregateError` with `(errors: readonly Error[])`, and one of `SuppressedError` with `(error: unknown, suppressed: unknown)` | Taken                                                          |
| No constructor, and a family whose constructor takes the facts                                                                              | Taken: the family writes the sentence                          |
| No constructor, and `DOMException` as the base                                                                                              | Taken: its `(message?: string, name?: string)` is not compared |
| A constructor `(message: string)`, with a required `message`                                                                                | Taken                                                          |

The two lists of parameters are the same when each is assignable to the other. So `(message?: string, options?: ErrorOptions & { line?: number })` is refused too: `new SomeError()` and `new SomeError(message, options)` both compile.

A correct class can have the parameters of `Error` too: `constructor(path?: string, options?: ErrorOptions)` that writes its own sentence. The compiler does not compare names, so it cannot tell that class from one with no constructor. The text is true for both and names both ways out: write a constructor, or make the optional string required. With `path: string | undefined`, a caller that has no path says so.

The parameters of `SuppressedError` are written out as `[error: unknown, suppressed: unknown, message?: string | undefined]`. `SuppressedErrorConstructor` types the first two as `any`, which matches every type, so it would refuse `(host: string, port: number, note?: string)`. The `undefined` is needed: an optional parameter of a constructor takes it, and an optional member of a tuple does not under `exactOptionalPropertyTypes`.

A class that inherits the constructor of `DOMException` is a gap: the type does not refuse it, and the lint rule has no `super()` call to report. Its two optional strings are also the parameters of a class with two optional facts.

The last row is a gap of the type: the compiler does not compare the names of parameters, so `message` is a string as `term` is. `zukhruf/no-error-message-parameter` reports that class.

A class with several situations becomes a family with a leaf for each one ([ADR 0005](./0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)). `brandFamily` does not check the constructor, because a family is never thrown: its leaf is checked with the constructor that it inherits.

## Considered Options

- **Only the lint rule.** It runs later than the compiler, and only in a repo that uses `@zukhruf/eslint`. A class with no constructor has no `super()` call, so the rule would need a second check for it.
- **`never` in place of the text**, as the other checks of `brand` do. The compiler then says `is not assignable to parameter of type 'never'`, which does not name the next step.
- **Refuse each constructor whose first parameter is a string.** It would refuse `(term: string)`, which is a fact.
- **A type that compares the parameters and gives the text.** This option was selected.

## Consequences

- **This breaks a consumer that brands a class with no constructor**: its next typecheck fails with TS2345 at the `brand` call. The fix is a constructor that takes the facts, and the callers then give facts in place of a sentence. Nothing changes at run time, and the keys stay.
- `RefusedDataError` of `@zukhruf/evals`, `RefusedCardError` of `@zukhruf/hugging-face` and `WorkerUnavailableError` of `@zukhruf/pool` had no constructor. The first two are families now, whose leaves take the facts, and the third has one of its own. `ComposeStackStartError` of `@zukhruf/compose-stack` took a finished `message`, which the type does not see. It takes the reports of the services now.
- The type cannot tell a fact from a sentence in a parameter with another name, such as `reason`. Whether the text is a fact is a judgment for a reviewer.

## Confirmation

The type tests in [src/types.test.ts](../../src/types.test.ts) have an `@ts-expect-error` line for each refused base, with `brand` and with `brandOperational`, and for a constructor with an optional fact. They also have the text of the compiler, and a call for each shape of a constructor of its own that is taken.
