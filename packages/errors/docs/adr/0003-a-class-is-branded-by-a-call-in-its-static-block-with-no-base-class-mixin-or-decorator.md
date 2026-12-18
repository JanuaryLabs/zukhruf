# A class is branded by a call in its static block, with no base class, mixin or decorator

Status: Proposed 2026-12-18 (backlog #9198). Ezz approved the design on 2026-12-18; the paper is for his review before any code.

Decision-makers: the zukhruf session of 2026-12-18 (errors paper); Ezz approved `brand` called in a `static {}` block ("Approve (Recommended)").

The leaders attach the identity in four ways (survey, 2026-12-18):

| Tool                                      | How the identity is attached                                         |
| ----------------------------------------- | -------------------------------------------------------------------- |
| Temporal                                  | A class decorator, `@SymbolBasedInstanceOfError('Name')`             |
| LangChain.js                              | A mixin: `class X extends ns.brand(Error)` adds a class to the chain |
| `@portable/errors`, Effect, better-result | A base class or a class factory (`TaggedError('X')`)                 |
| pool, capricious cli                      | A function called after the class                                    |

zukhruf has three facts that rule out the first three:

- **Node runs no decorators.** The tests run the TypeScript source through Node's type stripping, and `@d class X {}` is a `SyntaxError` on Node 26 (survey probe `dec.mjs`); TC39 decorators are stage 3 and not in V8 there (pool ADR 0027).
- **A class keeps its native base.** Node core subclasses `TypeError` and `RangeError` per code, and a zukhruf error can do the same. A shared base or a mixin puts one class between every error and its base.
- **No shared base for warnings.** [Root ADR 0011](../../../../docs/adr/0011-a-package-warning-is-an-instance-of-its-own-class-which-the-package-exports.md) makes each process warning `extends Error` directly, with no base class; Ezz rejected a shared warning abstraction. A brand helper must not bring one back.

## Decision

Each class calls `errors.brand(this, '<name>')` in its own `static {}` block. The call sits in the class body, so a class moved or copied to another file keeps its brand; in a static block `this` is the class. The class `extends` what it extends today. `brand` adds no class to the chain, and it leaves `name` to the class.

## Considered Options

- **A decorator**, as Temporal. A `SyntaxError` under Node's type stripping on Node 26.
- **A mixin**, as LangChain.js. A class in every chain, and its brand is an own field that fails the rpc rebuild (ADR 0001).
- **A base class or a class factory**, as `@portable/errors` and Effect. Against root ADR 0011, and it blocks a native base such as `RangeError`.
- **A call after the class**, as pool and capricious. It works, but the call is apart from the class, so a moved class can lose it.
- **A call in the static block.** This option was selected.

## Consequences

- The package needs ES2022 static blocks, which Node 26 and TypeScript 7 with `erasableSyntaxOnly` run (survey probe).
- A class branded this way has a `static` block. The `no-static-method` rule of `@zukhruf/eslint` reports static methods and static fields that hold a function, not a static block (`packages/eslint/src/class-shape/no-static-method.ts`, read 2026-12-18).
- Pool and capricious move their calls from after the class into its static block.

## Confirmation

- Survey probe `sketch.ts` (2026-12-18): a call in a `static {}` block runs under Node type stripping and passes TypeScript 7.0.2 with `erasableSyntaxOnly`, `verbatimModuleSyntax` and `noImplicitOverride`.
- Probe `tsprobe/scope.ts` (main session): `static { errors.brand(this, 'DisposedError'); }` compiles, exit 0.
- At the code step: requirements 8 and 10 of the [README](../../README.md#requirements), a branded class that `extends RangeError` among the test rows.
