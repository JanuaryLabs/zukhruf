# test-plan

Deals the workspace's tests to machines, and gives the matrix of the test job. It reads how long each test file took in the last completed runs of the calling workflow, green or red, which [`run-planned-tests`](../run-planned-tests/README.md) keeps, and takes the fewest machines that each end within `target-minutes`, their setup included.

It cuts a project over several machines by its files when its test target is the one of `@zukhruf/nx/test`. A file with no time counts as the average file. In a repository's first run no file has a time, so the plan deals the files evenly over `max-machines`. A report that it cannot read counts as missing: a plan can be worse for it, and it still runs every test.

```yaml
permissions:
  actions: read # the reports of the earlier runs
  contents: read
jobs:
  plan:
    runs-on: ubuntu-latest
    outputs:
      matrix: ${{ steps.plan.outputs.matrix }}
      machines: ${{ steps.plan.outputs.machines }}
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
      - id: plan
        uses: JanuaryLabs/zukhruf/.github/actions/test-plan@main
        with:
          selection: affected
          target-minutes: 15
          max-machines: 5
```

| Input            | Meaning                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `selection`      | `affected`, for the tests of what changed since `NX_BASE` (`affected-range` sets it), or `run-many`, for all. |
| `target-minutes` | The minutes that one machine may take, its setup included.                                                    |
| `max-machines`   | The most machines that a plan may use.                                                                        |
| `exclude`        | Projects to leave out, as `nx --exclude` takes them.                                                          |

| Output     | Meaning                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------- |
| `matrix`   | The matrix of the test job. `run-planned-tests` takes one entry of it.                   |
| `machines` | The number of machines, `0` when no test needs to run. The test job must not start then. |

The test machines must be runners of the same size as the one that plans, because the plan counts this runner's CPUs. A renamed workflow has no earlier runs, so its first plan is one of a first run. Pin `@main`, as with `setup-workspace`.
