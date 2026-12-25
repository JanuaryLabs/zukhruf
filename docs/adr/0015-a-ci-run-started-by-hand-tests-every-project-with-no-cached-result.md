# A CI run started by hand tests every project with no cached result

Status: Accepted 2026-12-11.

Amended on 2026-12-26 (#10186, b7124d0bc, 2773bb7ff): the plan reads the reports of the last five completed push runs that kept test reports, green or red, and of the newest completed full run. Before, it read only green push runs. Eleven red runs in a row then left it with no times, and no run had measured the suite of `systemd`, which had grown. Each test file now takes its time from the newest of these runs that measured that file. So for tests, "the newest run that has it" in the amendment of 2026-12-22 holds for each file and not for the task, and the measure of one test task can come from several runs. A test task that failed or was skipped on a machine of a run takes no time from that run. A dependency build still takes its time from the newest run that built it.

Amended on 2026-12-24 (#9902, #9906): the workflow is `.github/workflows/check-and-test.yml`, named Check and test, so the command below is `gh workflow run check-and-test.yml -R JanuaryLabs/zukhruf --ref main`. The plan job calls the action `test-plan`, which reads the reports of push runs and of the newest full run ([ADR 0018](./0018-a-repository-composes-its-ci-from-actions-and-the-test-machines-come-from-a-plan.md)). For decision 4, the action takes the task graph from a file (`--graph=<file>`) and not from stdout, where a plugin or a config may print too.

Amended on 2026-12-24 (f1916e4af): the engine of a test machine asks `mirror.gcr.io` for the images of Docker Hub first, because Docker Hub's CDN dropped a layer in the middle of a test. The mirror can serve an older image for a short time after a tag moved, so a weekly run right after a move can still test the old version, and the next one tests the new. On 2026-12-24 the mirror had the same digests as Docker Hub for `mysql:lts`, whose tag had moved less than two days before, `mariadb:lts`, `postgres:18-alpine` and `alpine:latest`.

Amended on 2026-12-22 (#9581, 2c72dbe0): the plan job also reads the test profiles of the newest finished run by hand or by schedule, because only those runs build every dependency and so give the dependency builds their times. The consequence below that a full run's profile never moves the plan of a push run no longer holds: a task takes its measure from the newest run that has it, which can be that full run.

Amended on 2026-12-15 (#6687, Ezz chose a weekly run): `ci.yml` also runs this full run on a schedule, each Monday at 04:43 UTC. Nx keys a cached test by its files, so a test of a database whose image tag floats (`mysql:lts`, `mariadb:lts`, `postgres:18-alpine`) would replay an old pass after the tag moves to a new server version; the weekly run tests that version. A scheduled run, like a run by hand, writes nothing to the shared cache.

Decision-makers: Ezz, who ruled on 2026-12-11 that the production go of `@zukhruf/sql` needs five full CI runs in a row that pass, each of which tests every project and not only what changed, with the open CI flakes fixed.

A CI run on a push tests only what changed. `.github/workflows/ci.yml` runs `nx affected` from the last green run of `main` ([ADR 0007](./0007-release-does-not-wait-for-ci.md)), and Nx replays the result of a task whose inputs it has seen before from the shared cache ([ADR 0014](./0014-ci-reads-and-writes-the-shared-self-hosted-nx-cache-and-only-main-writes.md)). So a push run says that the change is green. It cannot say that the whole suite passes again and again: a flaky test of a project that no push changes never runs, and a test that passed once comes back from the cache. A run of every project, with no result from the cache, is the evidence that Ezz's gate asks for, five times in a row.

## Decision

1. **A run started by hand (`workflow_dispatch`) is a full run.** Every nx call of the workflow uses `nx run-many` where a push run uses `nx affected`, and the jobs skip the `affected-range` step. The darwin job runs when a `platform:darwin` project exists, not only when one changed. The run takes no input: a run by hand that tests only what changed would repeat the last push run.
2. **A full run reads no result from the Nx cache** (`NX_SKIP_NX_CACHE=true`), so each test runs. It keeps the read-only token of the cache, as every run that is not a push does.
3. **A full run has a concurrency group of its own** (its run id). It never replaces or waits for the pending run of a push, and two full runs never replace each other. It changes nothing for the push runs, and the release does not wait for it, as it waits for no run of CI.
4. **The plan job deals a full run's tests with the same `tools/test-split`**: `nx run-many -t test --graph=stdout` gives the task graph in the shape that `nx affected` gives.

Start one with:

```sh
gh workflow run ci.yml -R JanuaryLabs/zukhruf --ref main
```

## Considered Options

- **An input `all: boolean`.** A run by hand with `all: false` would be a copy of the last push run, so the input would only allow a run with no use.
- **A scheduled full run.** The gate needs runs when a release is about to go, and a schedule runs whether a gate is open or not.
- **A full run that reads the cache.** The tests whose inputs did not change would come back from the cache, so the run would prove what the last push run proved.

## Consequences

- A full run builds each project's dependencies again too, as `NX_SKIP_NX_CACHE` skips every cached task, so it takes longer than a push run.
- The plan job reads the task profiles of push runs only (`gh run list --event push`), so a full run's profile never moves the plan of a push run.
