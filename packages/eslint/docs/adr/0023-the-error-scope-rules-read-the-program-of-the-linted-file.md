# The error scope rules read the program of the linted file

Status: Accepted 2026-12-18 (backlog #9198).

Changed 2026-12-18 (#9238): a fourth rule, `zukhruf/unique-error-name`, in the same block. It reports each `brand(…)` or `brandFamily(…)` on an `ErrorScope` whose name an earlier brand of the same package already took, with the file and line of the first; a leaf and a family count together. It reads the package's files as `zukhruf/one-error-scope` does: the shipped source files of the linted file's program that the package holds, once per program, by path and then by place. Ezz moved the check here on 2026-12-18 from the scope, which threw at the second brand of one name: at run time the scope cannot tell a second class with one name, a bug, from the same module evaluated again, which is legal (a test's `?copy` import, hot module reload), and `@zukhruf/errors` no longer refuses it (errors ADR 0002). The lint rule sees the source, where the two are different: two calls, or one call read twice. The text below keeps its date's three rules, and its "the scope refuses a second brand of one name" holds no longer. Since @zukhruf/errors no longer refuses a name branded twice at run time, `zukhruf/one-error-scope` keeps one scope per package so that the package declares its prefix once, in the one literal that `zukhruf/no-foreign-error-scope` checks; the context line below that cites the runtime refusal is history.

Changed 2026-12-24 (#10149): `brandOperational(this, …)` brands a leaf as `brand` does (errors ADR 0006), so `zukhruf/no-leaf-error-subclass` counts it as a leaf and `zukhruf/unique-error-name` counts its name.

Decision-makers: Ezz, on shipping the three rules with `@zukhruf/errors` v1 (2026-12-18: no subclass of a leaf, one `ErrorScope` per package, the scope is the `package.json` name). The zukhruf session of 2026-12-18 that built the rules decided how each one reads the code, below.

`@zukhruf/errors` brands the error classes of a package with an `ErrorScope` that names the package (errors ADR 0002), and only a leaf is thrown: a class with subclasses is an abstract family (errors ADR 0005). Its types refuse most mistakes, but the compiler checks one call at a time, and three states pass it:

- A class that `extends` a leaf compiles when it keeps the leaf's `name`: TypeScript has no `final`.
- A package can construct two scopes. The scope refuses a second brand of one name only among its own brands, so two scopes let two classes take one key.
- The type of the scope is `` `@${string}/${string}` ``, so any scoped name compiles, also another package's.

## Decision

Three rules in `base`, in the block `zukhruf/base/error-scope`, at `error`, for TypeScript files that are not tests, `src/testing` or fixtures: `zukhruf/no-leaf-error-subclass`, `zukhruf/one-error-scope` and `zukhruf/no-foreign-error-scope`. They report only where `ErrorScope` is used, so `base` turns them on for every repo, as it does `zukhruf/require-warning-code`.

- **Types, not import names.** Each rule knows `ErrorScope` by the class that declares it: a class named `ErrorScope` in a file whose nearest named `package.json` is `@zukhruf/errors`, from its source or its `.d.ts`. An import under another name, a namespace import and a re-export resolve to it, and a class of another package with the same name does not. `base` already parses every TypeScript file with the project service.
- **A leaf is a class with `brand(this, …)` in a static block,** on a value whose type is an `ErrorScope`. The superclass of `extends` resolves through the checker, so a leaf of the same file and a leaf that another file of the program declares are both found.
- **The other files of a package come from the program.** `zukhruf/one-error-scope` reads every source file of the linted file's TypeScript program that its package holds, once per program, and orders the scopes by path and then by place. The first is the package's scope; each other one is reported, with the file and line of the first.
- **The package is the nearest folder whose `package.json` has a `name`.** A `package.json` with no name, such as `{ "type": "module" }` in a subfolder, names no package and is passed over.
- **Tests are not checked.** A test of `@zukhruf/errors` builds several scopes and the subclass of a leaf, to prove what the package does with them. `zukhruf/one-error-scope` also leaves the scopes of test files out of its count.

## Considered Options

- **The AST of the linted file only.** It finds a leaf of the same file, but not one imported from the module that holds a package's errors, which is the common case, and it cannot see a second scope in another file.
- **The Nx file map, as `manifest/dependency-checks` reads it.** It lists a project's files across tsconfigs, but it needs Nx 23.2 or later and its cache, and a consumer of `@zukhruf/errors` may not use Nx. Each file would also be parsed a second time to find `new ErrorScope(…)`, and the parse alone does not tell an `ErrorScope` of `@zukhruf/errors` from another class of that name.
- **The program of the linted file.** This option was selected. The project service already holds every file of the tsconfig, parsed and bound, and the checker resolves each name.

## Consequences

- A leaf that only a `.d.ts` declares is not checked: the declaration file has no static block, and nothing in its types tells a branded leaf from another class with a literal `name`. A subclass of a leaf of a package installed from npm is therefore not reported. Inside a workspace whose packages resolve to their source, such as zukhruf with the `@zukhruf/source` condition, the source is read.
- `zukhruf/one-error-scope` counts the files of one program. A scope in a file of another tsconfig of the same package is not counted. In the libraries of zukhruf, `tsconfig.lib.json` includes every file of `src` but the tests and `src/testing` (as `packages/eslint/tsconfig.lib.json` does), so the scopes that ship are counted together.
- The first scope of a package is the first by path. Which of two scopes is reported follows the file names, not the history.
