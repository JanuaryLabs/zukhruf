# Copied code

This package keeps the copies of code inside itself listed below, each with its places. Two places inside one package count as two (root ADR 0001, rule 2): each copy stays a copy until a third place needs the same knowledge.

## Copies in source files

**The match of `EDEADLK` by its number (shipped code).**

- Places: `isDeadlock` of `src/folder-problem.ts` (source) and `isDeadlock` of `src/classify.ts` (copy, unit 3 of #8876).
- Same: an error whose `errno` is `-os.constants.errno.EDEADLK` is `EDEADLK`. libuv has no name for that errno, so `isErrno` of `@zukhruf/fs`, which reads `code`, never matches it.
- Changed: nothing.
- A fix to one copy is made in both, and the commit names both files. A third place that needs the match extracts it.

## Copies in test files

**The `ss` and `ps` stand-ins that a test puts first on the PATH (test code).**

- Places: `standIns` of `src/process-listeners.test.ts` (source), and `listeningEnv` of `src/served.test.ts` (copy, unit 2 of #8876).
- Same: an `ss` that prints the given `ss -ltnpH` lines, and a `ps -o pid=,ppid= -p` that prints the parent of each asked pid it knows and exits with 1 when one is missing, each written as a Node script with a shebang into a `bin` folder of a temporary folder.
- Changed: `standIns` also writes an `lsof` that checks its arguments and cuts a command to 9 characters without `+c 0`, takes an exit code for each tool, and can make `ps` wait on a connection; `listeningEnv` writes only what a listening endpoint on Linux needs.
- A fix to one copy is made in both, and the commit names both files. A third test file that needs the stand-ins extracts them.
- Third place, kept on purpose: `standIns` of `src/spotlight.test.ts` (unit 4 of #8876) writes `df`, `mdutil` and `mdfind` stand-ins the same way (a Node script with a shebang in a `bin` folder first on the PATH). It is not extracted here: Ezz ruled on 2026-11-17 that no `src/testing/` folder is made, and any other module under `src/` ships in `dist`. A test primitive for fake programs belongs in `@zukhruf/testing`, which changes that package's API and waits for Ezz's go (#8917). Until then, a fix to the shared mechanism is made in all three files.

**A port that nothing listens on, and an HTTP server of fixed JSON answers (test code).**

- Places: `closedPort` and `modelServer` of `src/served.test.ts` (source), and `closedPort` and `jsonServer` of `src/stored.test.ts` (copy, unit 3 of #8876).
- Same: `closedPort` is byte for byte the same. Both servers listen on a free loopback port, answer a GET with a JSON body and 404 to any other request, and close every connection when disposed.
- Changed: `jsonServer` answers each path of a table (`/api/ps`, `/api/v0/models`); `modelServer` answers only `/v1/models`, with a status, a raw body, a host and a request count.
- A fix to one copy is made in both, and the commit names both files. A third test file that needs them extracts them.
