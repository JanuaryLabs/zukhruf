# nx-release-version

Runs `nx release version` for the checked-out commit. Nx writes the versions that the conventional commits since the newest `release/*` tag ask into the checkout only: the action passes `gitCommit`, `gitTag`, `gitPush` and `stageChanges` as `false`, whatever `release.version.git` in `nx.json` says, so the release makes no commit, no tag and no push ([ADR 0008](../../../docs/adr/0008-the-release-writes-no-commit-and-tags-the-pushed-commit.md)). The lock file is not updated: nothing reads it after this step.

Nx reads the current version from the newest release tag that the commit holds, because `version.conventionalCommits: true` sets the `git-tag` resolver. When a release tag already names the commit, a run of this commit made the tag and stopped before the end (#4692). The action then writes the version of that tag again and sets `tagged` to `'true'`, so the publish sends what npm does not have and the job makes no tag. A commit with nothing to release, such as one with only `docs` commits since the tag, leaves `version` empty. So does a workspace whose release group matches no project, as a new repo before its first public package: nx release would exit on that config error, so the action checks it first and logs `<sha> has nothing to release: release group "<name>" matches no project.` Before the first release tag exists, `version.fallbackCurrentVersionResolver: "disk"` makes Nx start from each package.json version.

A new entry of a release project's `migrations.json` (the file that `nx-migrations` in its `package.json` names) has no `version`: the action writes it, into the checkout only, for `generators` and `packageJsonUpdates`. The version is that of the oldest release tag in the unbroken run of tags, counted from the newest that the commit holds, whose file has an entry of that name, or the version being released when the newest tag has none. So a later release writes the same version again, and an entry that was removed and added again gets the later one. An entry that has a `version` keeps it. Nx skips an entry with no version and prints no error, so when the action cannot write one, it fails with the names of the entries before the job makes a tag. Keep the path of a released `migrations.json`: at a new path no tag holds its entries, so those with no version get the version being released, and `nx migrate` runs them again.

```yaml
permissions:
  contents: write # release-tag makes the tag
  id-token: write # npm provenance
steps:
  - uses: actions/checkout@v7
    with:
      ref: ${{ github.sha }}
      fetch-depth: 0
      persist-credentials: false
  - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
    with:
      registry-url: https://registry.npmjs.org/
  - id: version
    uses: JanuaryLabs/zukhruf/.github/actions/nx-release-version@main
  - if: steps.version.outputs.version != '' && steps.version.outputs.tagged == 'false'
    uses: JanuaryLabs/zukhruf/.github/actions/release-tag@main
    with:
      version: ${{ steps.version.outputs.version }}
  - if: steps.version.outputs.version != ''
    uses: JanuaryLabs/zukhruf/.github/actions/nx-release-publish@main
    with:
      token: ${{ secrets.NPM_ACCESS_TOKEN }}
```

| Output    | Meaning                                                                            |
| --------- | ---------------------------------------------------------------------------------- |
| `version` | The version that the commit releases; empty when it has nothing to release.        |
| `tagged`  | `'true'` when a release tag already names the commit, `'false'` when it needs one. |

`nx.json` needs `releaseTag.pattern: release/{version}`, `version.conventionalCommits: true` and `version.fallbackCurrentVersionResolver: "disk"` (for a repo's first release), as `@zukhruf/nx/release.json` has. The checkout needs `fetch-depth: 0`, so that the tags and the history are there. The `preVersionCommand` runs with `node_modules/.bin` on `PATH`, so it can call `nx`. [`version.mjs`](version.mjs) runs from the workspace root as `node --input-type=module - < version.mjs`. `node --conditions=@zukhruf/source --test .github/actions/nx-release-version/version.test.mjs`, from the root of zukhruf, tests the versions of the migrations. Pin `@main`, as with `setup-workspace`.
