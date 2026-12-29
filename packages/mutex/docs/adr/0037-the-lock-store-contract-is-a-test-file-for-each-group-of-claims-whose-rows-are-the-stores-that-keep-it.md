# The lock-store contract is a test file for each group of claims, whose rows are the stores that keep it

Tests changed on 2026-12-29 (#11961): a store is a row of a case only when its own code decides that case. A case that shared code decides has one row, and the comment beside the rows names the test that covers the other stores. The numbers of cases in the Confirmation are of 2026-11-29.

Status: Accepted 2026-11-29 (backlog #6459). It supersedes [ADR 0030](./0030-each-lock-store-runs-the-lock-store-contract-from-its-own-tests-and-a-capability-is-a-typed-parameter.md) for its structure. Its typed capabilities stay.

Amended on 2026-11-29 (#6567) for item 3: the rows of the eight groups with server-backed stores run one after another again (51579394). With every row at once, their server-backed rows timed out on CI's 4-processor runner on every push since 85aeefd2. Only `on-disk`, whose stores are file stores, keeps its rows at once. Rows at once for the other groups wait on the load-sensitive waits of #6495.

Decision-makers: Ezz set the rule ("we shall never import test files"), refused the split by layer, and approved the plan "move only". The study session study-2d moved the groups.

Under ADR 0030, each store's `<store>.contract.test.ts` called functions from `src/testing/contract/*.ts`, and those functions registered the tests. Thus a test file imported its tests from modules that were not test files. Two facts of node:test made this a problem:

- node:test runs files at the same time, and in each file it runs the top-level tests one after another (node 26, `internal/test_runner/utils` `parseCommandLine`: a child process has concurrency 1, and the runner has `--test-concurrency`, else `true`). Thus the nine groups of a store ran in sequence. To run them at once, a store file had to schedule them itself, for example with `describe` and a concurrency from `docker.info()`. Ezz rejected that wrapper.
- node:test reports each case under the module that called `test()`. In the full run of 2026-11-27 (suites-4), the modules of `src/testing/contract/` held 624 of the 955 cases of the mutex, and their summed time was 1,585 of 2,476 s.

## Decision

1. Each group of claims is one test file in `src/lock-stores/`: `single-process`, `acquire-modes`, `holder-check`, `durable-tokens`, `databases`, `on-disk`, `sessions`, `threads` and `processes`. The claims live in the file that runs them.
2. The rows of a group are the stores that keep it. A group whose claims take only a `Subject` lists the subjects with `describe.each` of `@zukhruf/parameterized-test`. A group that takes a capability, such as `SharedByProcesses` or `OnDisk`, keeps its generic function in the file, and a loop at the end of the file calls it for each subject module (`import * as`), so that each row carries its subject and its capabilities together.
3. The rows run at the same time: `describe('<Group>', { concurrency: true }, …)` around them, which is node's own option. The inner suites inherit it. Each test opens its own fixture.
4. The capability types stay typed values (ADR 0030). The capability types of the session stores moved from `contract/sessions.ts` to `src/testing/contract/subject.ts`, beside `SharedByProcesses`, `SharedByThreads` and `OnDisk`. `src/testing/contract/` keeps only helpers that register no tests: `subject.ts`, `peers.ts`, `keys.ts` and `window.ts`.
5. When a store is not a row of a group, a comment beside that group's rows tells why. No store has a `<store>.contract.test.ts`.

## Considered Options

- **The wrapper in each store file**: `describe(subject.name, { concurrency })` around the imported calls. It kept the imported tests and scheduled them by hand. Ezz rejected it.
- **A split by layer**: the `Mutex` stories once on the memory store, and only the claims that depend on the store for each store. It removes many cases, but it loses the end-to-end proof for each store and the real latency under the `Mutex`. Ezz refused it.
- **Inline bodies in `describe.each` for every group**: one form for all files. For the large groups (`processes` is 470 lines), every line would move, and `git blame` would lose the history. Those files moved as they were, and git records them as renames.

## Consequences

- To add a lock store, write its subject and add it to the rows of each group whose claims it keeps ([recipe](../recipes/write-your-own-lock-store.md#test-your-lock-store)).
- The case names begin with the name of the outer suite of the group, for example `Single process`.
- Over a slow link to a remote engine, the same failures happen at once and in sequence: SQL Server's lease renewal (#5973), the 1 s connect timeout of the MariaDB driver (#6194) and the heartbeat of the Docker engine store (#6190). A failure that comes only from the load of the rows at once is work, not a reason to run them in sequence.
- A lint rule of `@zukhruf/eslint` that refuses `test()` and `describe()` outside a test file is #6452.

## Confirmation

For each moved group, the names of its cases before and after the move were the same set, compared from JUnit against the run of the old files or against suites-4: 4, 18, 35, 78, 23, 132, 204, 30 and 100 cases. Every group passed on Docker Desktop before its commit. #6459 records the CI run of each push.
