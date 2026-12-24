# run-planned-tests

Runs the tests of one machine of a [`test-plan`](../test-plan/README.md) matrix. It fails when a test fails and when the tests changed git's tree: a file that a test writes and git does not ignore changes the next cache key of its project, so no later run hits the cache.

Pass or fail, it keeps the reports that the next plan reads, in the artifact `test-<machine>`: the Nx profile, the CPU and wall time of each test file, the JUnit report of each project and the time that the machine's setup took.

```yaml
test:
  needs: plan
  if: needs.plan.outputs.machines != '0'
  runs-on: ubuntu-latest
  timeout-minutes: 30
  strategy:
    fail-fast: false
    matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}
  steps:
    - uses: actions/checkout@v7
    - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
    - uses: JanuaryLabs/zukhruf/.github/actions/run-planned-tests@main
      with:
        entry: ${{ toJSON(matrix) }}
```

| Input   | Meaning                                                 |
| ------- | ------------------------------------------------------- |
| `entry` | The machine's entry of the matrix, as `toJSON(matrix)`. |

An `env:` on the step reaches the tests. The projects need the test target of `@zukhruf/nx/test`, which writes `test-cpu.jsonl`; git must ignore that file. Pin `@main`, as with `setup-workspace`.
