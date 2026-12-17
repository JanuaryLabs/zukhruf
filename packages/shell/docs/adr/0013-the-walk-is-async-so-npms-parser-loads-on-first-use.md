# The walk is async so npm's parser loads on first use

Status: Accepted 2026-12-17 (backlog #8849, part 5). Amends [ADR 0003](./0003-the-walk-is-an-iterator-that-yields-each-script-each-command-and-each-script-it-does-not-read.md): `ShellLine.walk(start)` returns an `AsyncGenerator<Reached>`.

Decision-makers: Ezz, on 2026-12-17 (the "PART 5 DECIDED" line of #8849, approved in a dialog with zukhruf-66): the walk becomes an async generator, walk.ts stays a sync generator that asks its driver for npm's parser, and `Start.read` stays sync.

npm reads its options with `nopt` over the definitions of `@npmcli/config` (ADR 0006), and `src/npm-exec.ts` imported both at its top, so every host that loaded the package loaded them, also for a line with no `npx` or `npm exec`. Measured on the esbuild bundle of the package (load, parse and walk of a line with no npm runner, 40 interleaved node starts; `/tmp/pkg-survey-2026-12-16/measure-8849-part5/`): 89.5 ms with npm's parser against 78.5 ms with it stubbed. The cost is the evaluation of those modules; `getTypesFromDefinitions` takes 0.2 to 0.8 ms of it. agent-plugin's shell guard pays it on each Bash call.

## Decision

- `ShellLine.walk(start)` is an async generator: a host reads it with `for await` and stops it with `break`. The items, their order and the errors are those of ADR 0003 and ADR 0005.
- walk.ts stays a sync generator. The first time a walk of a line reads an `npm` or `npx` command, any subcommand (`program`, also in a loop's silent pass, on the left side of a pipe whose output the walk reads, and in a nested shell), it yields one internal request, `NPM_LOAD`. The driver in `ShellLine.walk` awaits `loadNpm()`, which imports `nopt`, `@npmcli/config` and its `lib/definitions/index.js` and `lib/type-defs.js` with `import()`, and gives the parser back through the walk's `next(parser)`; `yield*` carries it through the nested generators, and a silent pass's `drain` passes the request on. The request never reaches the host. Every script of the line keeps the parser, so a walk asks once.
- `loadNpm()` keeps its promise for the process, so a later walk gets the same parser at once.
- `src/npm-exec.ts` imports those modules only as types.
- `Start.read` stays sync: a read happens at many points inside the walk, and the shells' rules on a missing file (ADR 0012) need its answer at that point.

## Considered Options

- **A sync loader through `createRequire`.** The walk would stay sync, but esbuild does not bundle a `require` that `createRequire` makes, so agent-plugin's bundle, which ships no node_modules, would fail at the first npm runner.
- **Keep the eager imports.** Every host pays the load on every line, also on a line with no npm runner.
- **An async walk all through (each generator in walk.ts async).** Each of the walk's items would cost a promise turn in each nested generator, and the loop's silent passes, which drain a generator to its end, would become async too. One request at one point does the same work.
- **A host option that gives the parser.** Every host would load npm's modules itself to get a behaviour the package owns (Stable Dependencies: the package's own domain, npm's grammar, decides when it is needed).

## Consequences

- Each caller of `walk` writes `for await` and becomes async; a collect is `await Array.fromAsync(line.walk(start))`. agent-plugin's shell-traps and every host move with the release.
- esbuild bundles `import('nopt')` as `Promise.resolve().then(() => __toESM(require_nopt()))`, so in a one-file bundle the modules are still in the file but run only on the first npm runner. The bundle still holds and parses their text: on the devbox the bundle with lazy npm modules started in 76.2 ms (median, p25 75.4, p75 77.4) against 79.8 ms (p25 78.8, p75 81.4) for the eager one, and the bundle with npm's modules stubbed out in 67.2 ms (`/tmp/pkg-survey-2026-12-16/impl-8849-async/`).
- With esbuild's `splitting: true` and an `outdir`, npm's modules sit in chunks of their own that a walk with no npm command never reads: the async walk started in 68.0 ms (median, p25 67.1, p75 69.9) split against 77.0 ms (p25 75.6, p75 78.2) as one file, 40 interleaved starts on the devbox (`/tmp/pkg-survey-2026-12-16/measure-8849-part5/split/`). The README's "Bundle the package" recipe uses it.

## Confirmation

- `src/shell-line.test.ts`: a host process walks the built package with a module resolve hook; a line with no npm runner resolves neither `nopt` nor `@npmcli/config`, and a line with `npx` or `npm exec` resolves both. A table walks lines whose first npm runner stands in a loop, on the left side of a pipe, behind a wrapper, in a nested shell, and two runners in one line.
