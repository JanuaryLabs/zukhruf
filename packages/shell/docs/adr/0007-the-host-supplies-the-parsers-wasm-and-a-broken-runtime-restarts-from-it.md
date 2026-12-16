# The host supplies the parser's wasm, and a broken runtime restarts from it

Status: Accepted 2026-12-16 (backlog #8742, G7).

Decision-makers: Ezz, on 2026-12-16 (option a), on the change to callers (`ShellLine.parse` goes, `new ShellParser(module).parse` comes).

mvdan/sh runs as a Go program compiled to WebAssembly (sh-syntax's `main.wasm`). A throw from inside its Go runtime, such as a stack overflow on a 3,000-deep `( … )` that lands in its allocator, can leave the runtime broken: the next parse fails with "Invalid DataView length 4" or "memory access out of bounds" ([ADR 0005](./0005-a-text-not-in-its-variant-throws-shellsyntaxerror-and-any-other-failure-propagates.md)). So the package starts a new runtime after such a throw. Before this decision it read the wasm again with `import.meta.resolve('sh-syntax/main.wasm')`. A host that bundles the package (agent-plugin's shell-guard, ezzs-way-of-coding and subagents ship esbuild bundles with `main.wasm` beside them and no node_modules) parsed until the first overflow; after it, every parse threw `Cannot find package 'sh-syntax'` (probed 2026-12-16, #8742). sh-syntax 0.8.7 keeps its compiled module inside `getProcessor`'s closure, and its own restart (`runtime.go.exited`) does not fire for a runtime that is broken but has not exited (`lib/sync/processor.js`).

## Decision

- `new ShellParser(module)` takes a `WebAssembly.Module` of sh-syntax's `main.wasm`, which the host compiles from its own files or bundle. It starts a Go runtime from it with sh-syntax's `getProcessor(module)`, so a module that is not that program throws at once.
- `parser.parse(text, variant)` gives a `ShellLine`. Every script that the line's walk reads (`bash -c`, `eval`, a heredoc to a shell…) is parsed by the same parser.
- After a throw that is neither a `ParseError` nor a `ShSyntaxError`, the next parse starts a new runtime from the same module. The new runtime starts at the next parse, not in the `catch`, where the stack can still be nearly full.
- `ShellLine.parse` is removed, with no alias.
- The parse stays synchronous, because the walk is a synchronous generator that parses nested scripts as it meets them. sh-syntax's `sync` entry gives a synchronous `getProcessor`: it takes bytes or a compiled module and builds the instance with `new WebAssembly.Instance` (`lib/sync/processor.js`). The one asynchronous step, compiling the module, is the host's, before it makes the parser.
- `ShellParser` has no `Symbol.dispose`: sh-syntax gives no call that stops a Go runtime, and a runtime holds no handle that keeps the process alive. A dropped parser is collected like any object.

## Considered Options

- **a. The host supplies the wasm** (chosen). esbuild-wasm takes `initialize({ wasmURL | wasmModule })`; web-tree-sitter and sql.js take `locateFile`. The host knows where its bundle puts files; the package cannot.
- **b. A file convention.** The restart reads `new URL('./main.wasm', import.meta.url)` beside the package's module, and falls back to `import.meta.resolve`. This is an implicit API with a fallback, and the package's `dist/` has no `main.wasm`.
- **c. sh-syntax exports its compiled module, or a restart.** The fix would live in its owner, but the package would wait on an upstream release, and a bundle would still have to find the wasm for sh-syntax.

## Consequences

- Each host makes the parser once, with `new ShellParser(await WebAssembly.compile(bytes))`, and keeps it. Compiling `main.wasm` took 9 ms and a new runtime 2.5 ms on the devbox (2026-12-16).
- `@zukhruf/shell` reads no file. Its tsconfigs take the `DOM` lib for the `WebAssembly` types, which `@types/node` 26 does not declare.
- sh-syntax's `sync` entry still reads `../../main.wasm` beside its own module when it is imported, to build its default processor (`lib/sync/index.js`). A bundle has to give that read a file too: shell-guard's esbuild plugin swaps `sh-syntax/sync` for that. Only sh-syntax can drop the read (option c, as a gap in its own package).

## Confirmation

- `src/shell-line.test.ts`: "a failure of the parser leaves its next parse readable, wherever the stack overflows" and "a parser restarts from the module of its host in a bundle with no node_modules"; the second runs a copy of the built `dist/` with `main.wasm` beside it and no node_modules, and fails with `Cannot find package 'sh-syntax'` when the restart resolves the package (probed 2026-12-16).
- `mutate.mjs`: removing the restart, or restarting on the broken runtime, is caught.
