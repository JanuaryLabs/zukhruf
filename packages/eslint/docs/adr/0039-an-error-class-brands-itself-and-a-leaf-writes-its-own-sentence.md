# An error class brands itself and a leaf writes its own sentence

Status: Accepted 2026-12-30.

Decision-makers: Ezz, on the principle, on 2026-12-30: "An error class names one situation with one next step, and writes its own sentence." The zukhruf session of that day decided how each rule reads the code.

A package with an `ErrorScope` of `@zukhruf/errors` brands its error classes, so that `instanceof` knows an error of another copy of the package ([errors ADR 0003](../../../errors/docs/adr/0003-a-class-is-branded-by-a-call-in-its-static-block-with-no-base-class-mixin-or-decorator.md)). Two states break the principle and compile:

- A class that extends `Error` and calls no brand. Nothing tells its author that the package has a scope.
- A leaf whose constructor takes `message`. Each caller writes a sentence, so one class stands for several situations, and code that catches it must read the text to know the next step.

## Decision

Two rules. They read types, as the rules of [ADR 0023](./0023-the-error-scope-rules-read-the-program-of-the-linted-file.md) do.

`zukhruf/require-error-brand` reports a class that extends `Error` and has no `brand(this, …)`, `brandOperational(this, …)` or `brandFamily(this, …)` in a static block.

- **A scope turns the rule on.** It reports only in a package whose shipped files construct an `ErrorScope`. The scope can be in any file of the linted file's program, and the message names it, its file and its line. Tests, `src/testing` and fixtures neither count nor get a report.
- **The base can be any error.** `Error` of TypeScript's lib, `AggregateError`, `TypeError`, a class of the package and a class of another package count. A class that extends an error of a dependency is an error class of this package: this package names it and throws it.
- **An ambient class passes.** A `declare class`, and a class in a `.d.ts`, a `declare module`, a `declare global` or a `declare namespace`, can have no static block.
- **The class can name itself.** `static { errors.brand(PoolError, 'PoolError'); }` in the class `PoolError` is its brand, as with `this`. A report would lead to a second brand, which throws when the module loads.
- **A class with a brand passes, whatever its base is.** `zukhruf/no-leaf-error-subclass` reports a wrong base.

`zukhruf/no-error-message-parameter` reports a leaf, a class that `brand` or `brandOperational` brands, whose constructor hands one of its own parameters to `super()` as the message, as it is or as one branch of a condition.

- **The message is the argument for the base's parameter named `message`,** by the signature that TypeScript resolves: the first of `Error`, the second of `AggregateError`, and any place in a family. `super(path)` to a family whose constructor takes `path` and writes the sentence passes.
- **`message!`, `message as string` and `super(...args)` count.** They hand over the parameter as it is.
- **A branch of a condition counts** (`?:`, `??`, `||`, `&&`, also nested): `super(message ?? 'No key.')` and `super(where === undefined ? reason : …)` let the caller write the sentence in one case. One branch that is the parameter is enough. The test of the condition does not count, nor does the left side of `&&`, so a parameter that only chooses the sentence passes.
- **An expression that builds the sentence passes,** such as a template literal with the facts.
- **A family passes.** Its leaves hand it their sentence.

**Both are errors in `base`,** in the block `zukhruf/base/error-scope`, beside their siblings.

**The walk over the shipped files of a package is one function.** `require-error-brand` is the third rule that needs it, after `one-error-scope` and `unique-error-name`, which each had a copy. `readOncePerPackage` in `src/errors/shipped-files.ts` replaces the copies.

## What the rules do not see

- **Several situations behind one class.** A class with a `reason` or `code` field that picks one of several sentences writes its own text, so it passes. Whether the reasons are one situation is a judgment for a reviewer.
- **A leaf with no constructor.** It takes the `message` of `Error` from its caller, but it has no `super()` call to report.
- **A message that is a member or a copy of a parameter,** such as `super(options.message)`, `super(cause.message)` or a template that holds only `${message}`.
- **A brand after the class,** such as `errors.brand(PoolError, 'PoolError')` below it. The class is reported as one with no brand: move the call into a static block, and do not add a second one.
- **A family whose parameter for the sentence is not named `message`.**
- **A scope in a file that is in no program with the linted file,** such as a file of another tsconfig.
- **Whose scope the brand is.** `zukhruf/no-foreign-error-scope` and `zukhruf/one-error-scope` report a wrong scope.

## Considered Options

- **Report an unbranded error class in every package.** A package that does not use `@zukhruf/errors` would need it for one private class. Constructing a scope is the package's decision to brand.
- **Report every constructor parameter named `message`.** It would report a class that quotes another program's message as a fact inside its own sentence, and miss a parameter with another name.
- **Report the first argument of each `super()`.** It would report a leaf that hands a fact to a family that writes the sentence, and miss the message of `AggregateError`.
