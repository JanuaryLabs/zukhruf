# A named test file narrows test-bun, through a runner that Node starts

Status: Accepted 2026-12-26 by the owner (backlog #10240).

Decision-makers: Ezz, who chose the option `bun` ([ADR 0038](./0038-the-option-bun-of-the-test-area-gives-each-project-test-bun.md)) and on 2026-12-26, after he saw the runs before and after, picked "Apply it"; the session of #10240, on the measurements below.

`nx run <project>:test-bun -- src/a.test.ts` runs every test file of the project with exit code 0 (Bun 1.5.0, 2026-12-25). The command is `bun test … {args} "./src"`, and Bun adds the named file to the paths. The target `test` had the same fault. The owner ruled on it on 2026-11-22 (#3748, [ADR 0004](./0004-node-test-target-from-test-files.md)): a file after `--` narrows the run, as with `@nx/jest` and `@nx/vite`, because every test file ran with exit code 0 and agents kept using that form.

## Decision

`test-bun` follows the rule of `test`: the test files that a person names replace the selection.

1. **The command** is `node "<run-bun.js>" --parallel --concurrent --timeout=<timeout> --path-ignore-patterns=… --selection="<path>"… {args}`. `run-bun.js` ships beside `run.js` and starts `bun test`. The paths of ADR 0038 do not change, so a run that names no file runs the same files as before.
2. **One function, `runWords`, tells which words name test files** for both runners.
3. **A named file gets `./` in front.** Bun takes a bare `src/a.test.ts` as a part of any path, so it also ran `fixtures/inner/src/a.test.ts` of a nested project.
4. **Node starts the runner.** The key of `test-bun` then also has the Node version, `NODE_OPTIONS` and the runner's files, as the key of `test` has.

This supersedes ADR 0038 for the form of the command (its Decision 1), for the key (its Decision 3) and for its consequence "A named file does not narrow the run". The rest of ADR 0038 stays. Backlog #9960 (a repo that runs its tests on Bun only) asks for the same rule in its point 3, and this decision answers it.

## Considered Options

- **Keep the consequence of ADR 0038.** REJECTED. A person who asks for one file waits for every file, and no message says so.
- **Bun starts the runner.** REJECTED. The key would need no Node version. But `bun <script>` loads the project's `.env.local` and `.env.development`, and `bun test`, which reads neither, got their values from it: a test saw `WHO=development` where `bun test` alone gives the `WHO=test` of `.env.test`. `--no-env-file` stops that, but the `preload` of the project's `bunfig.toml` still runs in the runner.
- **No paths in the command, only ignore patterns.** REJECTED. A run with no named file then also runs the test files of a nested project and of `dist`.
- **`run.js` for both targets.** REJECTED. Its permits, its rerun of failed tests and its preload are for `node --test`, and each edit of them would change the key of `test-bun`.

## Consequences

- Each `test-bun` misses the cache once, after the upgrade.
- A change of the Node version runs `test-bun` again.
- When no named file exists, the run stops with exit code 1. When one of them exists, only that one runs, with exit code 0 and no word on the others, as in `test`. A glob that the shell did not expand names no file, as `bun test` takes no glob. Before, the other paths ran and the run ended with exit code 0.
- A word that names no test file, such as `login`, keeps the selection, so every test file still runs. Use `--test-name-pattern=login`.
- The value of a flag that is a word of its own and ends as a test file, as in `--test-name-pattern a.test.ts`, names a file, as in `test`. Use `--test-name-pattern=a.test.ts`.
- A Ctrl-C (SIGINT), a SIGTERM or a SIGHUP to either runner also ends the programs that the tests started. A program that leads a process group of its own can run on, and under `test` also one that ignores the signal. Each runner starts its test process in a session of its own, so the Ctrl-C of a terminal reaches only the runner, and the two runners differ in what they do with it.
- The runner of `test` sends the signal to the process group of `node --test`. Before, it sent it to that process alone, and a program that a test started ran on (measured 2026-12-26). The process of each test file now gets the signal itself, as under plain `node --test` in a terminal. So a test file that cleans up only on SIGTERM no longer cleans up on a Ctrl-C: before, `node --test` sent it a SIGTERM. Ezz kept this on 2026-12-26, by dialog: "Keep it".
- The runner of `test-bun` passes no signal on. It ends by the signal at once, and the keeper of `start()` ([ADR 0004 of @zukhruf/process](../../../process/docs/adr/0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md)) then sends Bun a SIGTERM, at which Bun ends its workers and their programs. A signal that is passed on does not do that: with two or more test files each worker of Bun leads a process group of its own, and at a SIGHUP Bun ended and left the programs of the tests running (Bun 1.5.0, 3 of 3 runs, 2026-12-26), as plain `bun test` does. The cost: the last lines of Bun can come after the end of the target or be lost, and the target ends by the signal, not with Bun's exit code 130 or 143.
- On Windows the runner starts Bun through the Windows path of `start()` ([ADR 0021 of @zukhruf/process](../../../process/docs/adr/0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)), and there too the runner of `test` passes no signal on. Nothing ran on Windows yet (#6161).
