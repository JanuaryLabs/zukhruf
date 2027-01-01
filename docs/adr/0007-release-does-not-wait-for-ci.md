# Release does not wait for CI

Amended on 2027-01-01 (#9317) for "The pre-push hook stays at lint, typecheck and build": it also runs each target named `check` (the copy ledgers, the README table and the peers of `tools/`), as it runs `api-report` since 2026-12-15. Only CI ran the copy check, and it was red in 4 of the 13 red runs of `check-and-test.yml` read that day. In the hook, the push of a225d38ee, which made one of them red, stops after 7 s. The tests stay in CI.

Amended on 2026-12-28, by the owner, for the two sentences about the test gate of `AGENTS.md` ("runs the affected tests before each commit", and "stays a step that the session runs before the commit"). A dialog asked whether `AGENTS.md` changes to match his rule, and he picked "Change it (Recommended)"; his rule in his words: "if you have other work to do or eixsting work that wait for test then don't stop it and if test fails then fix forward". Now the tests of the change itself are green before the commit: the suite of each package that the change touches. The gate over the affected projects is only started before the commit, in the background. The commit and the push do not wait for it, nor for a long suite such as `nx:e2e:image`, and a red result is fixed forward in a new commit. So a commit can reach npm before its gate ends, and what it has proved by then is the suites of the packages that it touches.

Amended on 2026-12-25 (#5121) for "It never cancels a run on `main`, so that each run ends": this is true only of a run that has started. The pushes that arrive during a CI run wait as one pending run, and when a newer push arrives, GitHub cancels the pending run and the newer one takes its place (the `concurrency` block of `.github/workflows/check-and-test.yml`). On 2026-12-25, 12 of the 75 completed push runs of that workflow were cancelled, and none of the 12 had started a job. No commit is left out, because the next run checks every commit since the last green run. But one red run can cover several pushes, and then it does not say which push broke `main`.

Amended on 2026-12-24 (#8378), by the owner ("Delete the input"): `affected-range` has no input `tested-tags` any more, and no tag moves its base. The base is the commit of the last successful run, or the empty tree when there is none. The last consequence below, that other repositories keep the default `release/*`, is no longer true: no repository releases after a green CI, and in a `deploy.yml` that did not give `tested-tags: ''` the default took a release tag on a commit that was never deployed as the base, so that commit's change did not ship (tokenshare, deploy run 49405761883).

Superseded in part on 2026-11-22 (#3271) for how the release versions and tags a commit. The release writes no commit to `main`, tags the pushed commit through the GitHub API and merges nothing into `main` ([ADR 0008](./0008-the-release-writes-no-commit-and-tags-the-pushed-commit.md)).

Superseded in part on 2026-11-22 (#4985) for the other repositories that use `affected-range`. deepagents, sdk-it and elt now release each push before CI too, and give `tested-tags: ''` ([ADR 0009](./0009-every-repository-releases-each-push-with-no-git-writes.md)).

A push to `main` is a release. Until this decision, `.github/workflows/release.yml` started only after a CI run on `main` passed (`on: workflow_run`). A red or cancelled run released nothing.

The cost was high. On 2026-11-20, the last 60 CI runs on `main` (about 30 hours) gave 33 green, 11 red and 15 cancelled runs, and 8 releases. A green run took 27.7 minutes (median). Sessions pushed every 8.2 minutes (median). One Docker test that failed in one package stopped the release of 40 packages. Seventeen `feat` and `fix` commits waited on `main` after `release/0.8.43`.

Most of what CI checks, a commit has already proved before the push:

- The pre-push hook runs lint, typecheck and build on each pushed commit, in a snapshot.
- The test gate of `AGENTS.md` runs the affected tests before each commit.

Established systems split the checks in the same way:

- **Presubmit and postsubmit.** In trunk-based development, as Google runs it with TAP, fast checks run before a change lands, and the full suite runs after it lands. A red postsubmit run does not stop the trunk. The team fixes forward or rolls back.
- **A deployment pipeline with promotion.** Humble and Farley (_Continuous Delivery_, 2010) build an artifact once, publish it as a release candidate, and let later stages promote the same artifact. On npm, the tool is the dist-tag: publish to `next`, then move `latest`. `typescript@next` and `react@canary` are channels of this kind. This repository promotes images in the same way (`.github/actions/ghcr-promote`).
- **Advisory checks.** GitHub calls a status check that reports and does not gate a check that is not required.

## Decision

The maintainer said on 2026-11-20: "let the release pipeline runs without checking for the test length type check and all this stuff. I still want ci to run but not to block the release anymore."

The maintainer then chose "Advisory only" for a red CI and "Keep the manual gate" for the push.

- `release.yml` runs `on: push` to `main`. It does not wait for CI.
- The release still builds the packages, because it cannot publish a package that does not build. It does not run lint, typecheck or tests.
- The release publishes to `latest`. A red CI run does not change npm. The next push fixes forward.
- The pushes that arrive during a release wait as one pending run, and a newer push replaces it. A release is never cancelled. The newest push releases every commit since the last release. The maintainer said of a release for each commit (#4831): "what is the point of releasing every commit if we have a newer one?"
- CI runs every target on each push to `main`, as before, and only reports. It never cancels a run on `main`, so that each run ends and says whether `main` is green.
- The pre-push hook stays at lint, typecheck and build. The test gate of `AGENTS.md` stays a step that the session runs before the commit.
- `affected-range` takes the base of CI from the last green run only (`tested-tags: ''`). A release tag can now be on a commit that CI did not check. If the tag moved the base, CI would never check the commits before the tag.

## Considered Options

- **Promote on green.** Each push publishes to `next`, and a green CI moves `latest` to that version. npm picks `latest` when it satisfies a range: with `latest` 0.8.44 and `next` 0.8.46, `^0.8.40` gives 0.8.44 and `^0.8.45` gives 0.8.46 (a probe of `npm-pick-manifest`, 2026-11-20). So a consumer stays on a green version until it asks for a newer one. CI must run `npm dist-tag` for this. Trusted publishing allows it as an opt-in since 2026-09-30, and the move to trusted publishing is #4064.
- **Publish to `latest`, and deprecate on red.** A red CI runs `npm deprecate` on the version. This repairs the damage after it occurs, and `npm deprecate` gave E403 on 2026-11-09.
- **The pre-push hook runs the affected tests.** No untested code then reaches npm. Each push takes minutes longer, and the Docker suites run on each push.
- **Advisory only, with the manual test gate.** This option was selected.

## Consequences

- A broken version can reach `latest` on npm. A consumer that installs it gets the fix in the next release.
- The release starts seconds after a push and takes about 5 minutes. A consumer can install the change without a wait for CI.
- A release writes a new version into each `package.json`. Between two CI runs there is now almost always a release, so CI finds every project affected, and the Nx cache misses almost every task. A CI run takes about 25 to 38 minutes. It gates nothing. #3271 records how versions can stay out of git.
- `main` gets a release merge after almost every push that releases. A session pulls that merge before its next push more often.
- Each release publishes about 40 packages. npm gets many more versions.
- The `workflow_run` trigger is gone, so zizmor's `dangerous-triggers` ignore for `release.yml` is gone too.
- A release can tag a commit that is no longer the newest one on `main`. When a push changes a workflow while a release runs, GitHub refuses that release's tag: `GITHUB_TOKEN` can never change a workflow, and GitHub compares the workflow files of a new tag with `main` (run 44790124711, 0.8.46, 2026-11-20). The maintainer chose on 2026-11-20 "Defer to the newer run": `.github/actions/push-release-tag` catches that one refusal, and the run ends without a publish. The push that changed the workflow started its own Release run, which releases the same commits. Any other refusal fails the run. A GitHub App token with the workflows permission was the other option. It would give a job that runs the build scripts of the repository the right to change workflows.
- The other repositories that use `affected-range` release after green CI. They keep the default `tested-tags: release/*`, and their ranges do not change.
