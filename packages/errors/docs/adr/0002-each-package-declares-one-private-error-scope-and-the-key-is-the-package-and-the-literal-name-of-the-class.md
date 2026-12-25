# Each package declares one private error scope, and the key is the package and the literal name of the class

Status: Accepted 2026-12-18 (backlog #9198). Ezz approved the design on 2026-12-18.

Changed 2026-12-18 (#9238): the scope no longer keeps the names it branded and no longer throws `<package> already branded the key <package>/<name>`. The scope cannot tell a second class with one name, which is a bug, from the same class module evaluated again while its scope module is not, which is legal: a test that imports one module under a second URL (`?copy`), or hot module reload of an edited file of error classes. Pool's own test of `pool-warning.ts?copy`, which imports the shared scope of `errors.ts`, threw at import. A second brand of one name now brands the new class as the first: the key goes on the new class's prototype, non-writable and non-configurable, and the class gets its own `Symbol.hasInstance`, so the errors of each evaluation are instances of the other's class. Two classes with one name in one package are reported by the lint rule `zukhruf/unique-error-name` of `@zukhruf/eslint`, which refuses two `brand` or `brandFamily` calls with one name in one package. One class branded twice still throws, by the runtime's `TypeError`, `Cannot redefine property: Symbol(Symbol.hasInstance)`. The text below is kept as it was accepted; requirement 18 of the [README](../../README.md#requirements) is now the re-evaluation row.

Amended on 2026-12-25 (#10138): `NameOf`, `OneLiteral` and `Concrete` are exported as `ErrorNameOf`, `IsOneLiteral` and `ConcreteClass`; `IsUnion` is inlined.

Decision-makers: the zukhruf session of 2026-12-18 (errors paper); Ezz approved the typed scope ("I like it") and asked where the errors are declared: in each package, by its own scope; he approved the leaf typing and the scope's refusal of a second brand of one name on 2026-12-18.

The three copies each spell the key by hand. Pool writes `brand(JobFailedError, 'JobFailedError')` after each class, with the prefix inside `brand`; capricious copies it with its own prefix. Nothing checks that the name given is the class's, so a copied line can give one class the key of another, and two classes then answer for each other. Nothing checks the prefix either. The survey's first sketch took the whole key, `brand(this, '@zukhruf/pool/DisposedError')`, which has the same gap.

TypeScript can check both. A class field `override readonly name = 'DisposedError'` has the literal type `'DisposedError'`, and a generic parameter can be inferred from the class and compared with the argument.

## Decision

A package declares one `ErrorScope` with its npm name, in a module of its own and unexported: `const errors = new ErrorScope('@zukhruf/pool')`. Each class gives its name as a literal and brands itself: `override readonly name = 'DisposedError'; static { errors.brand(this, 'DisposedError'); }`. The key is `` `${package}/${name}` ``.

```ts
type AnyErrorClass = abstract new (...args: never[]) => Error;
type NameOf<C extends AnyErrorClass> = InstanceType<C>['name'];
type IsUnion<T, U = T> = T extends unknown
  ? [U] extends [T]
    ? false
    : true
  : never;
type OneLiteral<N extends string> = string extends N
  ? false
  : true extends IsUnion<N>
    ? false
    : true;
type Concrete = new (...args: never[]) => unknown;

export class ErrorScope<const P extends `@${string}/${string}`> {
  constructor(pkg: P);
  brand<const C extends AnyErrorClass>(
    errorClass: C &
      (C extends Concrete ? unknown : never) &
      (OneLiteral<NameOf<C>> extends true ? unknown : never),
    name: NoInfer<NameOf<C>>,
  ): void;
}
```

`brand` brands a **leaf**, a class that is thrown. A class with subclasses is an abstract family, branded by `brandFamily` ([ADR 0005](./0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)).

- The leaf's name is inferred from the class only (`NameOf<C>`, with `NoInfer` on `name`), so the name given must equal the class's literal `name`.
- `OneLiteral` takes exactly one literal: a class whose `name` is `string` or a union of literals makes the parameter `never`, and the call does not compile.
- `Concrete` refuses an abstract class: a family is never a leaf.
- `P` must be a scoped npm name, `@scope/name`.

The scope keeps each name it branded, and a second brand of one name throws its own `TypeError`: `<package> already branded the key <package>/<name>`. This covers one class branded twice and two classes with one name, such as two leaves in two modules of one package that declare the same literal. The compiler cannot see the second case: it checks one call at a time, and no type state crosses from one statement to the next. It is the one illegal state of a key that only a run catches, and it fails at the load of the module, before any error is thrown. It stays a `TypeError`, as Node's own errors for a programming mistake, and the package adds no error class for it. The scope sees only its own names, so the refusal holds because a package declares one scope; each copy of a package has its own scope, and its brands are no second brand.

**This changes pool ADR 0027.** Pool ADR 0027 says "a renamed class keeps the key of its old name". Here the key follows the class's `name`, so a renamed `name` is a new key, and an older copy does not recognize the new one. A rename of `name` is already a change that callers see: they switch on `error.name`, and rpc sends the constructor's name as the wire key (rpc ADR 0002). A renamed `name` is a breaking change, released as one, and every caller moves in the same change (no backward compatibility). A class may still be renamed in code without a new key, by keeping its `name`.

## Considered Options

- **The whole key as a string**, `brand(this, '@zukhruf/pool/DisposedError')` (the survey's sketch, pool's and capricious' form). Nothing ties the key to the class or the prefix to the package.
- **A key decoupled from `name`**, so a renamed class keeps its old key (pool ADR 0027). The key and the name then say two things about one class, and nothing checks that they agree.
- **The runtime's `TypeError` for a second brand**, `Cannot redefine property: Symbol(Symbol.hasInstance)`, from `Object.defineProperty` on a non-configurable property (the paper's first judgment). It catches one class branded twice, but not two classes with one name: each has its own prototype and its own `Symbol.hasInstance`, so both brands succeed, and each class then answers `instanceof` for the other's errors.
- **A scope exported for other packages.** Another package could brand its classes with this package's keys.
- **One private scope per package, with the class's literal name.** This option was selected.

## Consequences

- Each leaf of a package that brands has one literal `name`. A union of its leaves is a discriminated union, and a `switch (error.name)` is exhaustive.
- A base class with subclasses cannot be branded as a leaf: its `name` is a union. It is an abstract family ([ADR 0005](./0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)).
- Two classes of one package with one name fail at load, by the scope's `TypeError`, not at compile time.
- The compiler cannot check that the scope string equals the `name` of the package's `package.json`, or that a package declares one scope. Two rules of `@zukhruf/eslint` check them, shipped with the first release (Ezz, 2026-12-18; [eslint ADR 0023](../../../eslint/docs/adr/0023-the-error-scope-rules-read-the-program-of-the-linted-file.md)): `zukhruf/no-foreign-error-scope` reports a scope whose package is not the nearest `package.json` name, and `zukhruf/one-error-scope` reports a second scope of a package. The second counts the files of one TypeScript program, so a scope in a file of another tsconfig of the package is not counted.
- Pool ADR 0027 gets a status note for this change when the pool moves onto the package.

## Confirmation

- Probe `tsprobe/scope.ts` (main session, TypeScript 7.0.2): exit 0, with an exhaustive `switch` over `e.name` under `noImplicitReturns`.
- Probe `tsprobe/mutated.ts`, the same file without its `@ts-expect-error` lines: three TS2345, `'"DisposedError"' is not assignable to parameter of type '"JobFailedError"'`, `'typeof Loose' is not assignable to parameter of type 'never'`, and ``'"pool"' is not assignable to parameter of type '`@${string}/${string}`'``.
- Probe `tsprobe/leaf-checks.ts` (main session, TypeScript 7.0.2), the three mistakes against the `OneLiteral` signature: the same three TS2345.
- Probe `tsprobe/dup-run.ts` (2026-12-18, Node 26.14.0): two classes with the name `SameError` in one scope, and one class branded twice, each throw `TypeError: @zukhruf/probe already branded the key @zukhruf/probe/SameError`.
- The three mistakes are `@ts-expect-error` lines of the package's type tests, and requirements 17 and 18 of the [README](../../README.md#requirements) are test rows.
