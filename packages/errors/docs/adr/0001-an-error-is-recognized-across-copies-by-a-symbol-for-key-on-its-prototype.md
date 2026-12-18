# An error is recognized across copies by a Symbol.for key on its prototype

Status: Proposed 2026-12-18 (backlog #9198). Ezz approved the design on 2026-12-18; the paper is for his review before any code.

Decision-makers: the zukhruf session of 2026-12-18 (errors paper), from the survey of 2026-12-18 and the probes of the main session; Ezz approved the API ("Approve (Recommended)").

One process can load two copies of a package: two installed versions (context-compiler and elt each load `@zukhruf/pool`, #6148), the source and the build of one workspace (capricious #8552), or two bundles. Each copy has its own class objects. `x instanceof Y` walks the prototype chain of `x` for the exact object `Y.prototype`, so a `catch` that tests the class of one copy misses the error of the other. Pool ADR 0027 fixed this for the pool with a `brand` function; capricious cli copied it for 22 classes, and deepagents text2sql wrote a third form for `UnreadableSql`. Three places hold the knowledge, so it moves into a package (root ADR 0001, rule 2).

Where the key lives decides one more case. @zukhruf/rpc sends an error as data and rebuilds it with `Reflect.construct(nativeBase, [message], Class)`: the class's constructor never runs ([rpc ADR 0002](../../../rpc/docs/adr/0002-an-error-crosses-as-data-and-is-rebuilt-from-a-list-of-classes-without-its-constructor.md)). A key that the constructor sets is missing on the rebuilt error.

The leaders that solve cross-copy `instanceof` (survey, 2026-12-18):

| Tool                | Where the key lives                                         |
| ------------------- | ----------------------------------------------------------- |
| Temporal            | `Symbol.for` marker on the prototype, `Symbol.hasInstance`  |
| rushstack TypeUuid  | `Symbol.for` on the prototype, `Symbol.hasInstance`         |
| Piscina             | `Symbol.for` getter on the base prototype only              |
| LangChain.js        | `Symbol.for` own field, from a mixin                        |
| `@portable/errors`  | `Symbol.for` own array of kinds, set in the constructor     |
| deepagents text2sql | `Symbol.for` own property, set in the constructor           |
| Node core           | a string `code` field; a private `Symbol()` inside          |
| Effect 4            | a string `_tag` field and a string type id; no `instanceof` |

## Decision

`brand` defines `Symbol.for('<package>/<name>')` on the prototype of the class, with the value `true`, non-writable and non-configurable, and gives the class a `Symbol.hasInstance` that reads it. `Symbol.for` reads the global symbol registry, which every copy and every realm of the process share, so each copy gets the same symbol. The key is read through the prototype chain, so a subclass instance passes the base's check. A subclass that is not branded inherits the base's `Symbol.hasInstance`; when `this` is not the branded class, the check is the prototype chain, as Temporal's.

This supersedes the pool-local `brand` of [pool ADR 0027](../../../pool/docs/adr/0027-a-pool-error-is-recognized-across-copies-of-the-package-by-a-symbol-brand.md). Pool ADR 0027 gets a status note when the pool moves onto this package, not before.

## Considered Options

- **The key on the instance, set in the constructor** (LangChain, `@portable/errors`, deepagents). It works across copies, but not for the rpc rebuild: probe `brandprobe/run.ts` printed `own rebuilt w/o ctor false` and `proto rebuilt w/o ctor true`.
- **A string field, `code` or `_tag`** (Node, Effect, TC39's Error `code` at stage 2). A plain `Error` with the field passes, and Ezz keeps classes at the catch site (pool ADR 0027). A protocol's code, such as Postgres `54000`, stays a field of its class.
- **Compare `error.name`.** A plain `Error` with the name passes (pool ADR 0027).
- **Load one copy only.** npm cannot dedupe two linked repositories or two ranges that do not overlap (pool ADR 0027).
- **The prototype.** This option was selected.

## Consequences

- An error of any copy and any version that brands the class with the same key is an instance; a copy without the brand is not, and its hosts update.
- The brand does not cross `structuredClone` or `postMessage`: symbol keys and own fields are dropped (survey, Node 26.14.0). @zukhruf/rpc owns the crossing.
- The pool, capricious cli and deepagents text2sql move onto the package and delete their copies; capricious closes the ledger of `packages/cli/docs/copied-code.md`.

## Confirmation

- Probe `brandprobe/run.ts` (main session, 2026-12-18, Node 26): `proto cross-copy true`, `proto rebuilt w/o ctor true`, `own rebuilt w/o ctor false`.
- At the code step: requirements 1, 2, 4, 6 and 12 of the [README](../../README.md#requirements) are rows of the package's tests, and pool ADR 0027's 11 mutations are run against them.
