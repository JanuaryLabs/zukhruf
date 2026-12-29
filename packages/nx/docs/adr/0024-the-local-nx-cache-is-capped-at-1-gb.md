# The local Nx cache is capped at 1 GB

Tests changed on 2026-12-30 (#11966): of the five tests that the Confirmation names, the two with the title "a cache cap that is there stays" stay, one for `init` and one for the migration. The other three are deleted.

Status: Accepted 2026-11-30 (backlog #6692).

Decision-makers: Ezz, who chose "1 GB" (AskUserQuestion, 2026-11-30); the zukhruf session d5422351, which measured the caches and the working sets.

Nx keeps the result of each cached task in a local cache, one folder for each repo under `~/.nx` (`nx/dist/src/utils/cache-directory.js`, `resolveSharedDataLocation`, nx 24.0.6). After each run, Nx trims the cache to `NX_MAX_CACHE_SIZE`, else to `maxCacheSize` in `nx.json`, else to a default that is a share of the disk (`task-orchestrator.js:249` `removeOldCacheRecords`, `cache.js:606` `resolveMaxCacheSize`). These facts made the default fail:

- On 2026-11-30 the disk filled. The release gate of #6677 (`nx affected -t test`, 55 projects) stopped with ENOSPC, and `df` showed 374 MiB free. `~/.nx` held 16 GB: deepagents 6.0 GB, meddit 3.8 GB, zukhruf 3.4 GB, text2sql 1.7 GB, sdk-it 905 MB and context-compiler 473 MB.
- The default is a share of the disk, so Nx trims nothing before a nearly full disk is full.
- Since 7da1ff6f every test target is cached ([ADR 0023](./0023-the-test-target-is-cached-keyed-by-node-platform-cpu-and-docker-engine.md)). Each test run now adds results, in each repo that moves to that release.

The measured working sets, from the live cache databases (MB of results used in the last 24 hours / 3 days / all known):

| Repo             | 24 h | 3 days | All  |
| ---------------- | ---- | ------ | ---- |
| meddit           | 528  | 1996   | 3286 |
| deepagents       | 489  | 932    | 932  |
| zukhruf          | 157  | 866    | 936  |
| elt              | 14   | 247    | 1088 |
| text2sql         | 0    | 790    | 1583 |
| context-compiler | 5    | 10     | 181  |
| sdk-it           | -    | 55     | 70   |

## Decision

`nx.json` has `"maxCacheSize": "1GB"`.

1. **`init` writes the cap** when `nx.json` has none (`addMaxCacheSize` in `src/generators/init/nx-json.ts`). A cap that is there stays.
2. **The migration `add-max-cache-size` (0.8.252) adds the cap** to a repo whose `nx.json` lists the three plugins of `init`, through the same `addMaxCacheSize` ([ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md) decisions 4 and 6). A cap that is there stays. A repo whose `nx.json` `init` did not write gets no change.
3. **zukhruf's own `nx.json` has the cap.** It registers the plugins from source, so the migration does not find it.

1 GB holds the results of a full day of work in every repo of the table. Nx counts the size it recorded for each result, not the size on disk, so a folder on disk is about twice the cap: zukhruf had 936 MB of known results in 2.0 GB on disk.

## Considered Options

- **The default of Nx, a share of the disk.** It trims nothing before the disk is full (the incident above).
- **A larger cap, such as 3 days of meddit (2 GB).** Ezz chose 1 GB. A day of work fits in every repo, and with a remote cache (#6676) the local cache needs only recent results.
- **`NX_MAX_CACHE_SIZE` in a shell profile.** It caps one machine and one shell, not the repo. A repo that someone clones on another machine stays uncapped.
- **A cleanup job that deletes `~/.nx` folders.** It deletes results that the next run needs, and Nx already trims by its own rule when it has a cap.

## Consequences

- A repo that runs the migration, or a new repo from `init`, trims its cache after each run to 1 GB of recorded results, about 2 GB on disk.
- A result older than about a day of work can be gone, so the next run of that task is cold.
- A repo that needs another cap sets another value in `nx.json`. `NX_MAX_CACHE_SIZE` wins over `nx.json` for one run.
- The migration reads "the repo ran `init`" from the three plugins of `init`, as `add-generated-source-defaults` does. The two lists are copies ([copied-code.md](../copied-code.md)).

## Confirmation

- Tests in `src/generators/init/generator.test.ts`: "a fresh workspace caps the local Nx cache at 1 GB" (RED before the change: `actual: undefined`, `expected: '1GB'`) and "a cache cap that is there stays".
- Tests in `src/migrations/update-0-8-252/add-max-cache-size.test.ts`: "a repo that ran init before the cap gets the nx.json that init writes now" (RED before the change: the `maxCacheSize` key was missing), "a cache cap that is there stays", and "a repo whose nx.json init did not write gets no change".
- Mutation proof (write-test's `mutate.mjs`, mutants in memory, 2026-11-30): each of the five tests fails for the break it claims. Dropping the call in `mergeNxJson` fails the first. `=` for `??=` in `addMaxCacheSize` fails the second. Dropping the `nx.json` update of the migration, or writing `"2GB"` there, fails the third. A migration that overwrites the cap fails the fourth. Dropping the check of the three plugins fails the fifth.
- A run with `NX_MAX_CACHE_SIZE=1GB` on 2026-11-30 trimmed zukhruf's folder from 3.4 GB to 2.0 GB through the eviction of Nx (#6692).
