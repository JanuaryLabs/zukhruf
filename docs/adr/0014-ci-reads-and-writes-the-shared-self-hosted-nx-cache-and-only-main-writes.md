# CI reads and writes the shared self-hosted Nx cache, and only main writes

Status: Accepted 2026-11-30 (backlog #6676, #6678).

Amended on 2026-12-24 (#9902, #9906) for decisions 2 and 6: the workflow is `.github/workflows/check-and-test.yml`, named Check and test, and its job `ci` is `checks`. The dokploy and npm-release generators write the wiring in a file of the same name.

Decision-makers: Ezz, who chose on four splits (AskUserQuestion, 2026-11-29 and 2026-11-30): "our own HTTP cache server, not Nx Cloud"; a setup that is "portable", with nothing that only he owns, so it can be repeated for a client; "option B", in which only CI on a push to main writes; and "check /ready first" over a CI run that fails while the server is down. The zukhruf session d5422351 chose the server and wired zukhruf's CI.

Nx keeps the result of each cached task in a cache. A run that finds the hash of a task in the cache replays its output and does not run the task. A cache that only one machine has helps only that machine. In zukhruf's CI, 94% of the task time that runs is tests, and every CI step that owns the run in zukhruf, deepagents, elt and meddit is `nx affected` (#6676). These facts made the cache that CI had too small:

- **zukhruf's CI kept `~/.nx` in the Actions cache, one entry for each job name** (`.github/actions/nx-cache/restore` and `save`, deleted in 87d59506). A job restored only the newest entry of its own name. When the test split dealt a task to another machine, that machine had no result for it. The entries shared the 10 GB Actions cache of the repo with every other cache, and GitHub evicted them (#4976).
- **deepagents, elt and sdk-it started each CI run with no Nx cache** (#6678).
- **A Mac and CI shared nothing.** A result that CI made could not save a session on the Mac a run, and the other way round.

Nx has a client for a [self-hosted remote cache](https://nx.dev/docs/kb/self-hosted-caching) over HTTP: it reads the server URL from `NX_SELF_HOSTED_REMOTE_CACHE_SERVER` and the token from `NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN`. A server that answers that API serves every machine that has the URL and a token.

## Decision

zukhruf's CI reads and writes the results of Nx tasks in one shared self-hosted remote cache.

1. **The server is [thilak-rao/remotecache](https://github.com/thilak-rao/remotecache)** (MIT, image `ghcr.io/thilak-rao/remotecache` v3.3.0, pinned by digest). The repo ezzabuzaid/nx-cache deploys it to limerence-dokploy through the `dokploy-stack` module, and its OpenTofu writes the URL, the tokens and the environment into each consumer repo (#6676). It is one container with storage on disk and eviction by size and age (`CACHE_MAX_BYTES`, `CACHE_TTL_HOURS`). It does not overwrite a result: a second PUT of a hash gets 409 (`src/cache/storage-strategy/file-system.ts:180`). A read-only token gets 403 on PUT (`src/cache/write-cache.ts:55`).
2. **Only a push to main writes.** The read-write token is a secret of the GitHub environment `nx-cache`, which only `main` may use. The jobs `ci`, `test` and `darwin` of `.github/workflows/ci.yml` name `environment: { name: push ? 'nx-cache' : '', deployment: false }`; `deployment: false` reads the secret and makes no deployment record. Every other run reads with the repo secret of the same name, a read-only token. Nx ignores a write that gets 403 or 409 (nx 24.0.6, `http_remote_cache.rs`). So a pull request never writes a result that `main` reads.
3. **`setup-workspace` connects Nx to the cache only when the server answers.** The action has the inputs `nx-cache-server` and `nx-cache-token`. A step writes the two `NX_SELF_HOSTED_*` variables to `GITHUB_ENV` only when it gets both inputs and `GET <url>/ready` answers. Otherwise it writes a warning, and the job runs with no cache. Nx 24.0.6 fails the whole run when a read from the remote cache fails: `getBatch` in `cache.js` has no `catch` around the remote read, and a probe with the unreachable server `https://127.0.0.1:9` stopped with "Failed to send request" and exit code 1, with the task not run (#6678).
4. **The Actions cache of `~/.nx` is gone.** 87d59506 deletes `.github/actions/nx-cache` and the `NX_MAX_CACHE_SIZE` setting of CI. No other workflow used them.
5. **A test result crosses only to a run on the same platform and CPU type.** The test target's key holds the Node version, the platform, the CPU type and the Docker engine ([nx ADR 0023](../../packages/nx/docs/adr/0023-the-test-target-is-cached-keyed-by-node-platform-cpu-and-docker-engine.md)). Lint, typecheck and build can cross platforms.
6. **The other repos get the same wiring through @zukhruf/nx**: the migration `add-nx-remote-cache` and the dokploy generator's `ci.yml` ([nx ADR 0025](../../packages/nx/docs/adr/0025-a-migration-and-the-dokploy-template-wire-ci-to-the-shared-nx-remote-cache.md)). A Mac reads with a read-only token through the agent shell (#6679, agent-plugin 795da24).

## Considered Options

- **Nx Cloud.** It charges 500 credits for each CI run, also when every task hits the cache. At about 2,100 CI runs a month across the repos, that is about $600 a month on the Team plan without the open-source plan (#6676); the private meddit alone, which the open-source plan does not cover, runs about 593 a month, about $165-205 (#5684). It also ties a client's setup to an account that only Ezz owns (#6676).
- **The `@nx/s3-cache`, `@nx/gcs-cache`, `@nx/azure-cache` and `@nx/shared-fs-cache` packages.** Nx deprecated them on 2026-05-21 after [CVE-2025-36852](https://nx.dev/blog/cve-2025-36852-critical-cache-poisoning-vulnerability-creep) ("CREEP", Cache Race-condition Exploit Enables Poisoning: in a cache on a bucket, "any contributor with pull request privileges" can put a result that a production build replays). They have a commercial EULA and a peer range below Nx 23, and `shared-fs` returns no cache outside CI (#6676).
- **nxcite/nx-cache-server.** thilak-rao/remotecache won for one container with storage on disk, eviction that it does itself, and a write that never overwrites (#6676).
- **The Actions cache of `~/.nx` for each job.** It missed on each task that the test split moved to another machine, it competed for the 10 GB of the repo, and other repos and the Mac could not read it (the context above).
- **Every run writes.** A pull request or a fork could write a result that `main` replays. Option B gives write access only to `main` (#6676).
- **CI fails while the server is down.** Nx would stop each run at its first remote read, so an outage of a cache, which only saves time, would stop every CI run and so every check of a release. Ezz chose the `/ready` check.

## Consequences

- Each job, each machine of the test split, the macOS job and each Mac session read the same results. A result that `main` writes serves the next pull request.
- The cache is a service to run. limerence-dokploy also runs production apps, and it was overloaded on 2026-11-24 (#6676).
- A job that starts while the server is down runs cold, with a warning. An outage in the middle of a job still fails it, because the check runs once, at the start.
- A pull request from a fork gets no secret, so it runs with no cache.
- A repo that has no `nx-cache` environment gets an empty one from GitHub on the first run that names it (nx ADR 0025).
- The before and after CI timings are open: an automation measures 7 days of zukhruf's green runs on 2026-12-07, and the rollout to elt and deepagents waits for it (#6678). Before, zukhruf's green CI took 12.1 min at p50 (2026-11-22 to 2026-11-29).

## Confirmation

- CI run 46453515877 (87d59506, a push in the `nx-cache` environment) wrote the builds of the dependencies of copy-check and readme-table. CI run 46454472675 (4ba4a541, a fresh runner with an empty local cache) read them back: "Nx read the output from the cache instead of running the command for 6 out of 7 tasks", each one marked `[remote cache]` (#6678).
- The live server: a PUT with the read-only token gets 403, and a second PUT of a hash that is there gets 409 (#6676).
- The `/ready` step, probed on the Mac: a live server gives the two lines of `GITHUB_ENV`; the dead `127.0.0.1:9` gives a warning, no line and exit code 0 (#6678).
- The release gate of f3af5afc on the Mac, which reads with the read-only token, had 8 `[remote cache]` hits over 55 projects (#6678).
- Sources: nx 24.0.6 `cache.js` (`getBatch`) and `http_remote_cache.rs` (lines 97 and 100); thilak-rao/remotecache `src/cache/write-cache.ts:55` and `src/cache/storage-strategy/file-system.ts:180`.
