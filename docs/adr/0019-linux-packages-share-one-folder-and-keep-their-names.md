# Linux packages share one folder and keep their names

Status: Accepted 2026-12-24 (backlog #10186).

Decision-makers: the maintainer, on building the package now ("systemd now, shared later") and on its design, which names the folder; the session of the design on the rest, after ADR 0013.

The first package that works only on Linux is `@zukhruf/systemd`, which drives systemd, the service manager of Linux. [ADR 0013](./0013-macos-packages-share-one-folder-and-keep-their-names.md) already answers where a package of one operating system lives, and what its name is, for macOS.

## Decision

A package that works only on Linux lives in `packages/linux/<name>`, as the mirror of `packages/macos`. Its npm name is `@zukhruf/<name>`, and its Nx project name is `<name>`, with no prefix for the platform.

- `@zukhruf/systemd` is `packages/linux/systemd`, project `systemd`.
- A package of this folder gets no tag for the platform when its tests run on each system. `platform:darwin` is for a project "that cannot run its tests anywhere but on macOS" ([ADR 0005](./0005-a-project-that-needs-macos-runs-its-targets-on-a-macos-runner.md)). The tests of `systemd` start a real systemd in a Docker container, so they need only Docker, and the project has its place in the normal Linux jobs of CI. The tests passed on one Linux machine. CI ran the whole suite for commit 857eae69c, and all 2,303 tests passed ([run 51873239655](https://github.com/JanuaryLabs/zukhruf/actions/runs/51873239655)). The suite took 36 min 12 s on one GitHub runner with 4 CPUs. A run on a Mac with Docker Desktop is not proved yet (2026-12-26).

A name takes a prefix only when the name alone is not clear, as in [ADR 0002](./0002-sqlite-packages-share-one-folder.md).

## Considered Options

- **A flat folder, `packages/systemd`.** The Linux packages then do not show as one group, as ADR 0013 says for macOS.
- **Inside `@zukhruf/launchd`.** That package works only on macOS, and it has the tag `platform:darwin`.
- **The folder, and the name of the subsystem.** This option was selected.

## Consequences

- The `workspaces` field of the root `package.json` lists `packages/linux/*`.
- A relative path in a package of this folder goes up three levels, for example `../../../tsconfig.base.json`.

## Confirmation

- `npx nx show project systemd --json` gives the root `packages/linux/systemd` and the tags `layer:island` and `std:base` (2026-12-24).
