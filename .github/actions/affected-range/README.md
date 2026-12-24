# affected-range

Sets `NX_BASE` and `NX_HEAD` for `nx affected`. The base is the commit of the last successful run of a workflow, which [`nrwl/nx-set-shas`](https://github.com/nrwl/nx-set-shas) finds. With no such run, as on a first run, the base is the empty tree: every file differs, so every project is affected and the workflow needs no second command for that case.

A release tag is never the base. A release does not wait for CI ([ADR 0007](../../../docs/adr/0007-release-does-not-wait-for-ci.md)), so its tag can be on a commit that CI did not test, or whose deploy failed. A base on that commit would hide its change from every later run (#8378).

```yaml
permissions:
  actions: read # nx-set-shas reads the workflow's runs
  contents: read
steps:
  - uses: actions/checkout@v7
    with:
      fetch-depth: 0
  - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
  - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
  - run: npx nx affected -t lint typecheck test build
```

A deploy that CI starts takes the base from its own last successful run, so a change whose rollout failed stays affected until a rollout succeeds:

```yaml
- uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
  with:
    workflow-id: deploy.yml
    last-successful-event: workflow_run
```

| Input                   | Default | Meaning                                                                    |
| ----------------------- | ------- | -------------------------------------------------------------------------- |
| `workflow-id`           | `''`    | The workflow file whose last successful run is the base; empty means this. |
| `last-successful-event` | `push`  | The event of that run.                                                     |

| Output | Meaning                                      |
| ------ | -------------------------------------------- |
| `base` | The commit, or the empty tree, of `NX_BASE`. |
| `head` | The checked-out commit, as `NX_HEAD`.        |

The checkout needs `fetch-depth: 0`, so that the history is there. [`range.sh`](range.sh) also runs on its own: `sh range.sh [last-green-commit]`. Pin `@main`, as with `setup-workspace`.
