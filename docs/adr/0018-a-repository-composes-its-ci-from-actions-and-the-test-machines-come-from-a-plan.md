# A repository composes its CI from actions, and the test machines come from a plan

Status: Accepted 2026-12-24.

Decision-makers: Ezz, who asked on 2026-12-24 whether each step of semantic-layer's CI belongs there, moves to zukhruf, or works around a gap of zukhruf, and approved the actions below on paper (#9906). On 2026-11-18 he ruled that zukhruf gives building blocks and never one shared pipeline (#3344).

Twelve repositories write their CI by hand from a generated start. What a test that starts containers needs in CI stood only inside zukhruf's own `ci.yml`: the plan of the test machines, the mirror of Docker Hub, the free disk, the SQL Server image, the reports for the next plan and the check of git's tree. So the other repositories copied parts of it. On 2026-12-24, nine workflow files of four repositories deleted the same toolchains, two computed the tag of the SQL Server image, and semantic-layer cut its tests into four fixed shards. In elt and deepagents, the first test that started a SQL Server built its image inside the test's time limit.

## Decision

1. **An action holds what several repositories must know; the workflow stays with the repository.** Jobs, matrix, permissions, runner and time limits stay in each workflow, because a composite action cannot declare them.
2. **Four actions carry a run of tests that start containers.**
   - `setup-docker` points the engine at the mirror and frees the disk when it is short.
   - `sqlserver-image` builds the image that the installed `@zukhruf/testing` runs.
   - `test-plan` deals the tests to machines.
   - `run-planned-tests` runs one machine of the plan.
3. **`test-plan` and `run-planned-tests` share a private contract.** The matrix entry, the report files and the artifact names pass from one to the other as one value, so no workflow repeats them.
4. **A plan never stops a test.** A missing or broken report makes the split worse, and every test still runs. With no report at all, the files are dealt evenly over the machines that the caller allows, as Buildkite, Knapsack and CircleCI do.
5. **The target covers the whole machine, its setup included.** A private repository pays for each minute of each machine, and the setup of a semantic-layer machine took 7 of its 16 to 23 minutes. The setup is measured in each run, because a typed number goes stale.
6. **One command of a tool gets no action.** `nx sync:check`, `prettier --check .` and zizmor stay as they are in each workflow: a wrapper would add code and remove none.
7. **zukhruf's own CI uses the same actions.** A defect in one of them shows here first.

## Considered options

- **One reusable workflow that every repository calls.** Ruled out in #3344: a repository could not add its own steps without an input for each.
- **The image of SQL Server in a registry.** Rejected in [ADR 0027 of `@zukhruf/testing`](https://github.com/ezzabuzaid/testrig/blob/main/packages/sqlserver/docs/adr/0027-a-sql-server-with-full-text-search-runs-an-image-that-the-fixture-builds-on-the-engine-from-the-plain-image.md): a second release path, and the license of Microsoft's image.
- **A Buildx container for the image build.** It needs a BuildKit image of its own, pinned in three places, and it became the builder of `docker compose build` too, which then found none of the engine's layers. The engine's own builder reads the GitHub Actions cache since Docker 29: 35 s against 60 s (run 51563080243).
- **The check of git's tree in the test runner of `@zukhruf/nx`.** On a developer's machine other sessions change the same tree while the tests run, so the check would fail for their work.
- **A machine count in place of a target time.** Most tools ask for a count. A push that changes one project then still pays for every machine.

## Consequences

- The actions are used at `@main`, so a push to `main` changes them in every repository at once. The Actions workflow tests each one on its good and its bad answers.
- A test project is cut only when its target is the one of `@zukhruf/nx/test`. Git must ignore `test-cpu.jsonl` in each repository.
- A renamed workflow has no earlier runs, so its first plan is one without reports.
