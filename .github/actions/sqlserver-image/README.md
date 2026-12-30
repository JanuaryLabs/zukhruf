# sqlserver-image

Builds the image that `SqlServer` of the installed [`@testrig/sqlserver`](https://github.com/ezzabuzaid/testrig/tree/main/packages/sqlserver) runs, SQL Server with Full-Text Search, with the GitHub Actions cache. Without it, the first test that starts a `SqlServer` waits for the build, which takes minutes and counts in the time limit of the test.

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: JanuaryLabs/zukhruf/.github/actions/setup-docker@main
    with:
      min-free-gb: 20
  - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
  - uses: JanuaryLabs/zukhruf/.github/actions/sqlserver-image@main
```

Call it after `setup-workspace`: it reads the recipe of the image from the installed package, or from `@zukhruf/testing` in a repo that has not moved yet. It has no input and no output. The engine's own builder makes the image, so the job needs no `docker/setup-buildx-action`. Pin `@main`, as with `setup-workspace`.
