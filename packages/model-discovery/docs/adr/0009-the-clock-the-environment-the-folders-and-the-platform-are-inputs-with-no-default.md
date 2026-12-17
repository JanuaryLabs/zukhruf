# The clock, the environment, the folders and the platform are inputs with no default

Status: Accepted 2026-12-17 by Ezz (backlog #8876).

Decision-makers: the zukhruf session 1b97a075, from root [ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md).

Today's code reads the machine where it runs: `globalThis` as the clock and `process.env` for each command (`servers.ts:73`, `probe.ts:58`), `process.platform` for dataless files (`walk.ts:83`), and the host reads `os.homedir()`. The agent-plugin CLI runs the same bundle on other hosts over SSH, and a test needs a home folder, a cache folder and walk roots of its own.

## Decision

- Each input that names the machine is required, with no default:
  - `clock` (`Clock` of `@zukhruf/async`): `DiskWalk` (its 15 s blocked check), `Spotlight`, `ProcessListeners`, and the served discoverers (2 s per request).
  - `env` (`Environment` of `@zukhruf/process`, which `Command` requires): `DiskWalk` (the walker child), `Spotlight` (`mdfind`), `ProcessListeners` (`lsof`, `ss`, `ps`).
  - `home`: `AppFolders`, `Spotlight`. `cacheDir`: `HuggingFaceCache`. `modelsDir`: `Ollama`, `LmStudio`. `roots`: `DiskWalk`. `platform`: `ProcessListeners`, `defaultRoots`.
  - `endpoint`: `Ollama`, `LmStudio`, `LlamaCppRouter`.
- `defaultRoots(platform)` is exported, for the host that wants today's roots: `/Applications`, `/Library`, `/Users`, `/opt` and `/usr/local` on macOS; on Linux each top-level folder of `/` except the folders of the operating system, and `/usr/local` (`roots.ts:6-46`).
- `ModelInventory` takes no clock: it waits on no timer.

## Considered Options

- **Defaults from `os.homedir()`, `process.env` and `globalThis`.** A test then changes the process; root ADR 0004 and testing ADR 0009 refuse that.
- **A clock on `ModelInventory`** (the brief of #8876). The inventory waits on nothing, so the clock would be an input for later. The discoverers that wait take it.
- **The Hugging Face cache folder from `HF_HUB_CACHE`, `HF_HOME` and `XDG_CACHE_HOME`.** That chain is the host's environment; the host reads it (`getHFHubCachePath()` of `@huggingface/hub`) and gives `cacheDir`.

## Consequences

- A host writes more at its composition root: each discoverer gets its folders and its clock.
- A test gives a temporary home, a fake clock and an `env` of its own, and needs no change to the process.

## Confirmation

- Root ADR 0004: "The clock is a required input … It has no default."
- `@zukhruf/process` `CommandOptions`: `readonly env: Environment; readonly clock: Clock` (`etc/process.api.md`).
- Tests in `src/disk-walk.test.ts` (unit 4): "the default roots of Linux are the top-level folders of / that the operating system does not own, and /usr/local", "the default roots of macOS are the folders people and their programs use"; in `src/spotlight.test.ts`, `Spotlight` runs its `df`, `mdutil` and `mdfind` stand-ins from the `env` it takes, with no change to the process.
