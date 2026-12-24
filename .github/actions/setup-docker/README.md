# setup-docker

Prepares the runner's Docker engine for tests that start containers. The engine asks `mirror.gcr.io` for Docker Hub's images first, because Docker Hub limits anonymous pulls by address and runners share addresses; it asks Docker Hub when the mirror has no answer. When the disk has less than `min-free-gb` free, the preinstalled .NET, Android, GHC and CodeQL toolchains go, which gives about 19 GB.

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: JanuaryLabs/zukhruf/.github/actions/setup-docker@main
    with:
      min-free-gb: 20
  - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
```

| Input         | Meaning                                                               |
| ------------- | --------------------------------------------------------------------- |
| `min-free-gb` | The free disk, in GB, that the images and containers of the job need. |

Call it before the first step that pulls an image. The engine reloads its settings and does not restart, so the job's `services:` keep running. The deletes take one to three minutes and go on beside the next steps, so the disk must hold what those steps write in that time. On 2026-12-24 a runner of a private repository had 14 GB free and one of a public repository 86 GB. Pin `@main`, as with `setup-workspace`.
