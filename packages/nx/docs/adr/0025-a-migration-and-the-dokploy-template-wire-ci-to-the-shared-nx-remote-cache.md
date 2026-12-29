# A migration and the dokploy template wire CI to the shared Nx remote cache

Tests changed on 2026-12-30 (#11966): of `add-nx-remote-cache.test.ts`, four tests stay: the inputs that stay, inputs that are an alias, a second run, and the comments. The test against the template of today and the others are deleted, and so are the checks of the cache in the test of `dokploy`.

Amended on 2026-12-24 (#9902, #9906): the generators write the CI workflow as `.github/workflows/check-and-test.yml`, named `Check and test`, with the job `check-and-test`. For decision 1, `checkAndTestYml` in `src/generators/dokploy/files.ts` renders the wiring for both generators in place of `ciYml`. For decision 5, it renders the three exported values, and the migration still imports them. `add-nx-remote-cache` (0.8.263) still edits `ci.yml`: it runs before `name-ci-workflow-check-and-test` (0.8.738), which renames the file.

Amended on 2026-12-25 (#6858): the migration no longer writes the parsed document back. For decision 2, it reads `ci.yml` with the document API and inserts its lines into the text, as `name-ci-workflow-check-and-test` (0.8.738) and `delete-tested-tags-from-affected-range` (0.8.760) edit theirs. The writer of `yaml` takes a comment under an empty value, such as `wait-all:`, as a comment of that value and moves it one level in. For decision 5, it still imports the three values, and `yaml` writes them as the lines to insert (a map in braces gets them as JSON). For decision 4, the migration parses the edited text before it writes it: when the text is not valid YAML, or does not have the values that the edits mean, `ci.yml` stays and a next step says what to add by hand. So a shape that the text edit gets wrong, such as a job with no `runs-on` that ends in its setup step, cannot leave a broken file. The same next step comes when a comment directly below a list stands at the column of the list and of its key: the text does not tell whether it ends the list or belongs to the next key, so the migration does not guess. Two more cases stay, with a next step: a `ci.yml` that names `setup-workspace` and is not valid YAML, and a job whose setup step has a `with:` that is empty or is no map.

Status: Accepted 2026-11-30 (backlog #6678).

Decision-makers: Ezz, who chose "a migration plus the template" over hand edits in each repo (AskUserQuestion, 2026-11-30); the zukhruf session d5422351, which chose the jobs that the migration edits and the cases it leaves alone.

zukhruf's CI reads and writes the results of Nx tasks in a shared self-hosted remote cache, the service of the repo ezzabuzaid/nx-cache ([root ADR 0014](../../../../docs/adr/0014-ci-reads-and-writes-the-shared-self-hosted-nx-cache-and-only-main-writes.md)). Nx calls this a [self-hosted remote cache](https://nx.dev/docs/kb/self-hosted-caching): Nx reads the URL from `NX_SELF_HOSTED_REMOTE_CACHE_SERVER` and the token from `NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN`. The wiring in a CI workflow has two parts:

- **An environment block on each job that runs Nx tasks.** On a push, the job names the GitHub environment `nx-cache`, with `deployment: false`. The environment holds the read-write token, and only `main` may use it. Every other run reads the repo secret of the same name, a read-only token.
- **Two inputs of zukhruf's `setup-workspace` action**: `nx-cache-server` from the variable `NX_SELF_HOSTED_REMOTE_CACHE_SERVER`, and `nx-cache-token` from the secret `NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN`. The action gives them to Nx only when the server answers `GET <url>/ready`.

The other repos need the same wiring: elt and deepagents call `JanuaryLabs/zukhruf/.github/actions/setup-workspace@main`, and ezzabuzaid/nx-cache gives each of them the variable, the secrets and the environment (#6676). The dokploy generator writes the one `ci.yml` that @zukhruf/nx has: the preset calls only `init`, which writes no workflow. The generator writes `ci.yml` only when it is missing ([ADR 0015](./0015-an-opentofu-module-of-zukhruf-holds-the-dokploy-delivery-and-the-dokploy-generator-writes-infra-once.md)), so a change to its template does not reach a repo that ran it before.

## Decision

@zukhruf/nx wires CI to the shared cache in two places, as [ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md) brings each change of generated output.

1. **The dokploy generator's `ci.yml` has the wiring.** `ciYml` in `src/generators/dokploy/files.ts` gives the `ci` job the environment block and the two `setup-workspace` inputs. The `gate` job of `deploy.yml` runs no Nx task, so it gets neither.
2. **The migration `add-nx-remote-cache` (0.8.263) adds the wiring to a repo that has a `ci.yml`.** It reads `.github/workflows/ci.yml` with the `yaml` package's document API, which keeps the comments. It edits each job that has a step `uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@<any ref>` and a `run:` step that runs Nx tasks (`nx affected`, `nx run-many` or `nx run` with `-t`, `--target` or `--targets`, or `nx run <project>:<target>`). `nx show`, `nx sync:check` and a command with `--graph` run no task.
3. **The migration adds only what is missing**, and a second run writes nothing (ADR 0017 decision 4). Inputs that the setup step has stay.
4. **The migration leaves a job alone, with a log that gives the fix by hand**, when the job names another environment, or when the setup step's `with:` is a YAML alias of a map that lacks the two inputs. An alias of a map that has both inputs counts as wired, so such a job gets only the environment block.
5. **The migration writes the generator's own values** (ADR 0017 decision 6). `files.ts` exports `nxCacheEnvironment`, `nxCacheEnvironmentComment` and `nxCacheInputs`; `ciYml` renders them into its text, and the migration imports them and sets them into the parsed document. The two places use different mechanisms (a template string, a YAML document with other jobs and comments) but one copy of the values, so they cannot drift.

## Considered Options

- **A hand edit in each repo.** Each repo that adopts the cache would need the same eight lines in each job, and a new repo from the dokploy generator would start without them. A migration already brings each change of generated output (ADR 0017).
- **A default in `setup-workspace` that reads the cache by itself.** A composite action cannot read the `secrets` context, so the job must pass the token. The environment block is a key of the job, not of a step, so no action can add it.
- **A workflow-level `env` block with the two variables.** Nx would read them in every step, but Nx 24.0.6 fails the whole run when a read from the remote cache fails (root ADR 0014). The `/ready` check of `setup-workspace` must decide whether Nx gets the variables.

## Consequences

- A repo gets the wiring when it runs `npx nx migrate @zukhruf/nx@latest` and `npx nx migrate --run-migrations` at 0.8.263 or later. The rollout to elt and deepagents waits for 7 days of zukhruf's CI timings (#6678).
- sdk-it has no `@zukhruf/nx` dependency, so `nx migrate` never runs the migration there. #6738 adopts @zukhruf/nx in sdk-it.
- GitHub makes an environment that a job names and the repo does not have. A repo that has no `nx-cache` environment gets an empty one on its first push after the migration. It has no secret, so the job reads with the read-only repo secret, or with no cache when that secret is missing too: `setup-workspace` connects only when it gets both inputs. The description of the migration in `migrations.json` says this.
- A pull request from a fork gets no secret, so its jobs run with no cache.
- A job that runs Nx only through `npm run` or a script gets no wiring and no log: the migration cannot see the Nx call.
- @zukhruf/nx depends on `yaml` `^2.9.1`.

## Confirmation

- 17 tests in `src/migrations/update-0-8-263/add-nx-remote-cache.test.ts`, through an @nx/devkit Tree. "a ci.yml that the dokploy generator wrote before the cache gets the ci.yml it writes now, and nothing is logged" compares the migration's output with the template of today. Other tests cover each `run:` form, the inputs that stay, a job with no zukhruf `setup-workspace`, another environment, the two alias cases, a second run, a repo with no `ci.yml`, the comments, and the entry in `migrations.json`.
- Mutation proof of the draft (write-test's `mutate.mjs`, mutants in memory, 2026-11-30): 18 of 18 mutants caught, after one added test (#6678).
- `src/generators/dokploy/generator.test.ts` matches the `ci` job's environment block and the two inputs, and proves that `deploy.yml` names no `nx-cache`.
- Commit f3af5afc. The release run 46485157567 published @zukhruf/nx 0.8.263. Its npm tarball holds `dist/migrations/update-0-8-263/add-nx-remote-cache.js`, the `migrations.json` entry, `yaml` `^2.9.1` and the template's `nx-cache-server` input.
- The same wiring, written by hand in zukhruf's own `ci.yml` (87d59506), wrote results in CI run 46453515877, and a fresh runner read 6 of 7 tasks from the remote cache in run 46454472675.
