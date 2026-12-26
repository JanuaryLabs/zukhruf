# A class says that a person can fix its error, and report gives a host the message or the stack text

Amended on 2026-12-25 (#10935) for "`report` does not throw" and "A long text is cut in its middle" below: the text of an error with no readable stack is cut from its parts (the name, the message and the last line) before they are joined. Joined first, a message of 2^29 - 29 characters passed the longest string of V8 (2^29 - 24), and `report` threw `RangeError: Invalid string length`. Each text is now cut where it is read, once, and the line in its middle counts what is left out of the whole. The limits stay the same, and so does every text that printed before, with one exception: a back-reference to a cut text whose short first line holds half of a surrogate pair now prints U+FFFD for it, as the first mention does. 34 thrown values gave the same text before and after the change, and that message prints with `... 536860914 more characters ...` (probed on Node.js 26.15.0).

Amended on 2026-12-26 (#11324) for "The writer of a class keeps its message safe" and the refused option "Redact the text in `report`": `report` replaces each secret of a known shape by `[redacted]`, in the stack text and in the message, before the text is cut. The refusal said that only the thrower knows which text is a secret. It was a session's reason, with no measurement. It does not hold for a key that a provider repeats: the thrower is the provider's SDK, or an error of the host around it, and neither says so. npm, LiteLLM and the GitHub Actions runner mask at the printer by default. The rule for the writer stays: a secret with no known shape prints. A run of letters and digits with no label or prefix is not redacted, as it is most often a hash or a name. A text with no secret of a known shape does not change. The shapes are those of `redactSecrets`, which `@zukhruf/model-middleware` uses too.

Status: Accepted 2026-12-24 (backlog #10149).

Decision-makers: the capricious session 769dd6c7, from the research and the design review of 2026-12-24. Ezz chose how far the redesign of failures a person can fix goes: "All six steps". This package is step 2.

A host prints two kinds of failure in two ways. For a missing key, a person needs the message, and a stack hides it. For a bug, the stack is what helps. capricious' bin decided from a closed list of classes, while the code that throws is an open set: systems, providers and packages. The lines of its `cli.ts` that name an error class for this decision went from 22 to 35 in 26 commits. For an error outside the list it rethrew, and Node prints an uncaught error with all its fields, so a request body reached the terminal.

The key of ADR 0001 says which class an error is. It does not say whether a person can fix it. Only the class that is thrown knows that.

How the leaders decide:

| Tool                                                                                                    | What decides                                                                                                |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [clipanion](https://raw.githubusercontent.com/arcanis/clipanion/master/sources/advanced/Cli.ts)         | A field on the error, `clipanion: { type }`; any other error prints its stack text                          |
| [oclif](https://raw.githubusercontent.com/oclif/core/main/src/errors/handle.ts)                         | Fields on the error, which `CLIError` sets; any other error prints its stack text                           |
| [AI SDK](https://raw.githubusercontent.com/vercel/ai/main/packages/provider/src/errors/ai-sdk-error.ts) | A `Symbol.for` marker on the error, which `isInstance` reads                                                |
| Bluebird                                                                                                | `OperationalError`, with a key on the error object                                                          |
| [PEP 249](https://peps.python.org/pep-0249/)                                                            | The class `OperationalError`: errors "not necessarily under the control of the programmer"                  |
| [cargo](https://raw.githubusercontent.com/rust-lang/cargo/master/src/lib.rs)                            | The bug is marked: an `InternalError` anywhere in the chain adds the bug note                               |
| Go `errors.As`                                                                                          | The first match from the outside, depth first, also through an error that holds several                     |
| VError `fullStack`                                                                                      | Decides nothing: gives the stack, then `caused by: ` and the stack of each cause, in a library with no host |

The word is the one of Node practice, which divides operational errors from programmer errors.

## Decision

`ErrorScope` has one more method, `brandOperational(errorClass, name)`. It does what `brand` does, with the same type constraints, and defines one more fact on the same prototype: `Symbol.for('@zukhruf/errors/operational')`. So there is one mechanism, and an operational class is always branded.

`report(error: unknown)` gives an `ErrorReport`: `{ kind: 'operational', message }` or `{ kind: 'unexpected', stack }`. The union gives a host no stack for an operational error and no bare message for any other.

- **Along `cause`, the first marked error from the outside decides**, as Go's `errors.As`. The messages join with `: ` down to it, so a wrapper adds its place and needs no mark. A `TypeError` that wraps a marked error is operational too, and its own message is in the line.
- **An unmarked `AggregateError` or `SuppressedError` is operational only when it has members and each member is.** Its own cause does not decide. Here the rule is cargo's and not Go's: one bug among the members must show. The members print on a line each.
- **`unexpected` holds stack text only**, of each error below the thrown one, each once. An error whose `stack` is no string gives its name and its message. A thrown object that is no error gives its type, not its contents; a thrown primitive gives its text.
- **A cause or a member that is no error gives its type only**, also a string. A `cause` is a field that the thrower fills, and a string there can be a response body.
- **`report` does not throw, for a graph of any shape and size.** It runs in the last `catch` of a program. A field that throws when it is read counts as absent. The rules of the walk are below.
- **The writer of a class keeps its message safe.** `report` knows only a secret of a known shape (#11324), and both `message` and `stack` hold the message. `report` does not escape a newline: a secret prints with or without it.

The second kind is `unexpected`, not `bug`: no mark means that no class spoke, as for a raw `ENOENT`. The type is `ErrorReport`, as the DOM has a global `Report`.

### One bounded walk of an error graph

Errors with their causes and members are a directed graph: errors are shared, and a cycle is legal. Two versions that followed each chain on its own failed, each on another shape (see Confirmation). What the leaders bound, and how they show a repeat (run on 2026-12-24: Node 26.15.0, Python 3, Go; VError from its source):

| Tool                    | Bounds                                                                                                                                   | A repeat                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Node `util.inspect`     | `depth` 2, then `[Error]`; `maxArrayLength` 100, then `... 3 more items`; `maxStringLength` 10,000 for a string, not for an error's text | `[Circular *1]` for a cycle; a shared error prints again in full   |
| Node, an uncaught error | The same print, with `depth` 5                                                                                                           | The same                                                           |
| Python `traceback`      | `max_group_width` 15, then `and 7 more exceptions`; `max_group_depth` 10, then `... (max_group_depth is 10)`; a chain has no limit       | One seen set for the whole print; a repeat is dropped with no note |
| VError `fullStack`      | Nothing                                                                                                                                  | None: a cycle does not end                                         |
| Go `errors.Join`        | Nothing                                                                                                                                  | Prints again in full                                               |

So `report` has Python's one seen set, Node's note at a repeat, and the limits of both:

- **Two passes.** The first decides, from every error, and does not know what prints. The second prints. Each reads the links of an error once, so both are linear, also for a graph with cycles.
- **The decision is one rule for every graph:** each path of deciding links must end at a marked error. A value that is no error, an unmarked error with nothing below it, or a cycle makes the whole `unexpected`.
- **The text has three limits:** 100 errors, 10 links down, and 10,000 characters of one error. A total and not Python's width for each group, as 15 members at each of 10 levels is no useful limit. The third limit is needed for the first promise: 100 long messages can pass the longest string of the engine.
- **A run that is left out ends at each unexpected error while one of the 100 places is free, so the first one always prints, and the line counts those that do not.** Python's `traceback` and Node's `inspect` keep the start of a list and count the rest, which is right when all items are alike. Here they are not: a test runner is the model, which counts what passed and prints what failed. Two places are kept free for this in a stack text.
- **Unexpected in that line means a dead end:** an error with nothing below it, with no readable message or that closes a cycle, or a member that is no error. A wrapper of a bug is not counted, and neither is an error below a marked one.
- **The last error of a run that is left out prints**, after the line that says how many are. The leaders keep only the start; but the innermost cause is most often the reason, and in an operational message it is the marked error.
- **A long text is cut in its middle.** V8 puts the message first and the outermost frames last, and a reader needs both; `inspect` keeps only the start, and only of a string.
- **A second mention is a back-reference** that names the error by its first line. A marked error prints its message again: it is the reason, a back-reference would name it by the same text, and each repeat takes one of the 100 places.
- **A link is read as a value and not through a getter.** A getter can make a new error at each read, and that graph has no end. Calling it once is no way out, as the decision has no limit. `inspect` does not call it either.

### What counts as an error

`Error.isError` is true for an error of another realm and for a structured clone. It is false for what Node gives in the `error` event of a worker thread: `Object.create` of the native prototype with the fields of the error as its own (`lib/internal/error_serdes.js`; run on Node 26.15.0, where `util.types.isNativeError` is false too, and `instanceof Error` is true). Node's own `isError`, which `util.inspect` uses, is `isNativeError` or `instanceof Error`. `report` uses that test, and asks the second kind for a string `stack` too, as `Object.create(Error.prototype)` alone says nothing. The mark is read as for any error: Node drops the class, so the error of a worker is `unexpected`. This is for `report` only. The `instanceof` of a branded class still holds only for a real error ([ADR 0004](./0004-the-instanceof-check-holds-only-for-a-real-error-by-error-is-error.md)).

## Considered Options

- **A list of classes in the host.** The throwers are an open set, so the list only grows.
- **A base class, `OperationalError`.** Against [ADR 0003](./0003-a-class-is-branded-by-a-call-in-its-static-block-with-no-base-class-mixin-or-decorator.md): it takes the place of a native base such as `RangeError`.
- **An option, `brand(errorClass, name, { operational: true })`.** A boolean flag. `brandFamily` is the precedent for a method.
- **A mark with no brand, as a second registry.** Two mechanisms on one prototype, and a marked class that `instanceof` misses in another copy.
- **A mark on a family.** Only a leaf is thrown ([ADR 0005](./0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)), and the siblings of a family differ in this.
- **Mark the bugs, as cargo.** Rust returns a failure and panics on a bug. JavaScript throws both, so an unmarked `TypeError` must count as unexpected.
- **Mark a class of another package.** It changes a foreign class for all its users. Wrap the error in a class you own.
- **Redact the text in `report`.** Only the thrower knows which text is a secret. This refusal ended on 2026-12-26 for a secret of a known shape (#11324).
- **Print with `util.inspect`.** It prints the own fields of an error, which this decision forbids, and the package imports nothing.
- **Number the repeats, as `<ref *1>`.** It needs a mark at the first mention, in a line that a person reads. The name of the error says the same.
- **A mark on the class, and one reader.** This option was selected.

## Consequences

- A host has one `catch` with `report`, and a new operational class needs no change in it.
- A bug that wraps an operational error prints as operational. This is the cost of the `errors.As` rule; the message of the wrapper still shows it.
- A structured clone drops the class, so it drops the mark. @zukhruf/rpc rebuilds a listed class with its prototype ([rpc ADR 0002](../../../rpc/docs/adr/0002-an-error-crosses-as-data-and-is-rebuilt-from-a-list-of-classes-without-its-constructor.md)), so the mark returns there. Neither package imports the other.
- `zukhruf/no-leaf-error-subclass` and `zukhruf/unique-error-name` of `@zukhruf/eslint` read `brandOperational` as they read `brand`.
- An `AggregateError` of another realm is decided as a plain error, by its `cause`: `report` knows the class by `instanceof`. The errors in its own `errors` array print, as they hold the reason, and so do those of any other class with such an array. The two fields of a `SuppressedError` of another realm do not print.
- A class whose `cause` is a getter has no cause for `report`. None of zukhruf or capricious has one (searched 2026-12-24).
- An `errors` array that is a proxy with a very large length is read to its end, as no limit applies to the decision. So is a plain array with a very large length and holes, by the print pass too: 100,000,000 holes take 15 s (third review of 2026-12-24).

## Confirmation

- `src/report.test.ts`, the second-copy test of `src/error-scope.test.ts` and the `@ts-expect-error` lines of `src/types.test.ts` are, with `src/report-graph.test.ts`, requirements 19 to 35 of the [README](../../README.md#requirements). Before the source changed, they failed with `errors.brandOperational is not a function` and `report is not a function`.
- The first version walked members with calls, and a `DisposableStack` with 3000 disposers that each threw made `report` throw `RangeError: Maximum call stack size exceeded` (review of 2026-12-24, Node 26.15.0). The tests with 100000 disposers and 100000 nested `AggregateError`s failed with that error before the walk changed, and the tests of a string cause and a string member failed as the string printed.
- The second version walked with a list of steps, but remembered only groups. A retry loop that kept each failure, with the previous one as its cause, printed each chain again: 8000 failures threw `RangeError: Invalid string length` (second review of 2026-12-24). On that version the test of 10,000 such failures and the test of 99 long messages failed with this error, and a random graph of 1,000 errors with 1,178 members read them 2,957 times.
- The third version printed 99 marked errors and not the one bug at index 150 of 200, and gave `Thrown: a value of type object` for the uncaught error of a worker (third review of 2026-12-24). On that version the test of one bug at 1,001 positions failed for the positions from 98 on, and the test with a real worker failed with this text.
- `src/report-graph.test.ts` builds random graphs from a seed. For 2,000 small ones the kind is compared with a second implementation of the rule, a least fixed point with no walk. For large ones it counts the reads of the members and not the time.
- 18 mutants of the third version and 27 of this one (2026-12-24, Node 26.15.0) each fail the tests, among them no seen set, no limit of each of the three, and a decision that stops at the errors that print. A walk with no seen set fails the count of reads of 12 nested groups, and not by a timeout.
- The two lint rules each had a red test first: `Should have 1 error but had 0`.
- The counts for capricious' `cli.ts` and the printed fields of an uncaught error are measurements of the research of 2026-12-24 (Node 26.15.0).
