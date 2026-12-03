# A recorder runs in every Node process of a test file

Status: Proposed 2026-12-03 (backlog #7062).

Decision-makers: the zukhruf session c0ef1e38, from the probes and the leader below.

The rule of ADR 0003 needs, for each test file, what it loaded and what it read. A test file here often does more than import modules:

- It starts child processes. The cross-process tests of `mutex` start `node` with `spawn(process.execPath, …)`.
- It reads files with `fs`: fixtures, docs, generated files.
- 24 test files pass an `env` object that they build themselves to a child, so a child can lose what the parent's environment carries.

The leader, `@useblacksmith/vitest` 0.7.2, records at run time in every Node process of a test:

- a resolve hook (`module.registerHooks`) for each module, and `require.cache` when the process exits;
- wrappers of the `fs` functions that read (`readFile`, `readdir`, `opendir`, `stat`, `lstat`, `access`, `readlink`, `realpath`); a file that the process wrote before it read it counts as its own output, not as an input;
- wrappers of `spawn`, `exec`, `execFile`, `fork` and their sync forms, and of `worker_threads`, which give each child and worker the recorder, and record the command and the file arguments of each child;
- one file for each process and thread, appended as the process goes, so a child that the test kills still counts.

Its README names what it cannot see: files that the global setup reads, programs that are not Node, a child started with `NODE_OPTIONS` removed, and a package changed in place at the same version.

## Decision

The runner preloads a recorder with `--import` into the process of each test file. The recorder:

1. **Names its test file** in an environment variable of its own, and puts itself in `NODE_OPTIONS`, so each Node child and worker records under the same test file.
2. **Records each module** in a load hook of `module.registerHooks`, with the blob hash of the source that Node loaded.
3. **Records each file that the process reads** through the `fs` functions that read. A file that the process wrote first is its output and is not recorded.
4. **Gives the recorder to each child,** also when the caller builds the child's `env` itself: the wrappers of `child_process` add it to the child's `NODE_OPTIONS`. It records the command of each child and each argument that names a file.
5. **Appends to one file for each process and thread** in a folder of the run. The runner reads these files after each phase and writes the record (ADR 0003).

## Considered Options

- **A static import graph.** It misses a dynamic `import()`, a child process and a file read with `fs` (ADR 0003).
- **`NODE_OPTIONS` alone, with no wrappers.** It reaches a child only when the caller passes its own environment on. The probe below showed it works for `env: process.env`; the 24 test files with an `env` object of their own can drop it.
- **V8 coverage of each process (`NODE_V8_COVERAGE`).** It gives the code that ran, not the files that were read, and it slows each test.
- **Use the recorder of `@useblacksmith/*`.** Its core is not a package of its own: each plugin (`vitest`, `jest`, `mocha`) bundles a copy in its `dist/core`. A dependency on a `dist` path of another runner's plugin can break in any of its releases.

## Consequences

- The record cannot see a Docker image, the state of a server, a program that is not Node, or a file that the global setup reads. A change there affects no file. Such a file runs in the second phase, and a failure there is named (ADR 0006).
- The `fs` wrappers run in each test process. Their cost must be measured beside a run without the recorder before the first release.

## Confirmation

- The probe of 2026-12-03 (Node v26.13.1): `node --import ./record.mjs --test` with a `registerHooks` load hook recorded `a.test.mjs` and `helper.mjs` under one process and `b.test.mjs` under another.
- The probe of 2026-12-03: with the recorder in `NODE_OPTIONS` and an owner variable, a test that started `node child.mjs` with `env: process.env` recorded `child.mjs` and `child-only.mjs` (loaded only by the child) under `spawn.test.mjs`, each with the blob of its source.
- `@useblacksmith/vitest` 0.7.2: `dist/core/src/record-child.js`, `fs-recorder.js` and `child-process.js`, and its README, "Caveats".
- The tests of the implementation will show a child with a hand-built `env`, a worker, a killed child and a file written then read, each recorded as this decision says.
