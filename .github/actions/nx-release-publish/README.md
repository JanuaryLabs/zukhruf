# nx-release-publish

Publishes the versions that `nx release version` wrote, with npm provenance when the repository is public. npm refuses provenance from a private repository, even for a public package, so a private repository publishes without it.

The registry decides what is published, not Nx. Before the publish, the action asks the registry for each release version (`GET <registry>/<name>/<version>`, from the registry of the npm config) and publishes only those it lacks. After the publish, it asks again every 15 s, for at most 10 min, because npm stages a publish for minutes before the registry serves it. It publishes once more each version that the registry still lacks, waits again, and fails with one line for each version that the registry never serves: the version, npm's answer to the second publish, and the registry's answer. npm answers that second publish "Cannot publish over previously staged version" while the first publish is still staged; the action keeps waiting then.

Why: Nx's result is not proof. Release run [49157310280](https://github.com/JanuaryLabs/zukhruf/actions/runs/49157310280) logged "Published to https://registry.npmjs.org/ with tag latest" for all 52 projects of 0.8.500, but the registry never recorded `@zukhruf/sqlite-open@0.8.500` and `@zukhruf/statistics@0.8.500`. The run was green, and each install of their dependents failed with ETARGET (#8150). A publish can also fail with a Rekor 409, and Nx then skips its dependents. Since the action reads the registry first, a re-run of an old Release run publishes only what that run left out. [`publish.mjs`](publish.mjs) has the details and the upstream issues.

```yaml
permissions:
  contents: write # the job writes the release tag (and, in a repo that commits its versions, the release commit)
  id-token: write # npm provenance, in a public repository
steps:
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

| Input      | Meaning                                                                                                                                                                                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`    | The npm token that publishes, given as `NODE_AUTH_TOKEN`.                                                                                                                                                                                                             |
| `projects` | Optional. The release projects to publish, as an Nx project pattern in the `--projects` syntax, such as `*,!tag:release:darwin`. Default: `*`. A job whose runner cannot build some packages publishes the others, and a job on a runner that can publishes the rest. |

`nx.json` must list `release.projects`: the action checks the version of each of them that `projects` selects on the registry. Pin `@main`, as with `setup-workspace`.
