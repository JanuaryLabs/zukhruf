# LM Studio is read through its REST API, not its SDK

Status: Accepted 2026-12-17 by Ezz (backlog #8876). Amended in unit 3: a `<publisher>/<repo>/` folder gives a model per GGUF quantization, `<publisher>/<repo>:<QUANT>`, with its `mmproj` GGUF as a `projector`, as the Hugging Face cache groups a revision (ADR 0006), and one model `<publisher>/<repo>` of its other model files; a served id joins a stored model only when it equals that model's id ([README, Departure 19](../../README.md#departures-from-8876)).

Decision-makers: the zukhruf session 1b97a075, from the probe below.

LM Studio keeps its models in folders (`~/.lmstudio/models/<publisher>/<repo>/`, or the `downloadsFolder` of its `settings.json`) and serves them from a local server. Its own CLI `lms ls` and `lms ps` ask the running daemon through `@lmstudio/sdk` (`lms` `list.ts:310`, `:55`). The SDK finds the daemon by GET `/lmstudio-greeting` on five fixed ports.

## Decision

- `LmStudio({ modelsDir, endpoint, clock })` reads the stored models from `modelsDir` with the folder grouping of the package, and claims `'owner'`.
- It reads the served models from the REST API of the server at the endpoint: GET `/api/v0/models`. Each model whose `state` is `loaded` is a `Served` with `status: 'loaded'` and `runs: { kind: 'stored', source: 'LM Studio', id }`. A model that is not loaded is only stored.
- Each request waits at most 2 s on the given clock (today's `servers.ts:154`).
- The package does not depend on `@lmstudio/sdk`.

## Considered Options

- **`@lmstudio/sdk` 2.1.0** (`system.listDownloadedModels()`, `listLoaded()`). With no LM Studio running, "Failed to connect to LM Studio" arrived as an uncaught rejection that escaped the `try`/`catch` around `await listDownloadedModels()` and killed the process (probe of 2026-12-17). A library cannot call it on a machine where LM Studio may be off. It also installs 12 packages (zod 3, chalk 4).
- **The SDK behind a port probe.** The probe and the SDK's connect can race: LM Studio can stop between them (TOCTOU).
- **The daemon only, as `lms ls` does.** A stopped LM Studio would show no stored model, although its files are on disk.

## Consequences

- The id that `/api/v0/models` gives for a loaded model must equal the id that the folder scan builds, or the served entry becomes `runs-unresolved`. It is not measured (README, Open for review).

## Confirmation

- Probe 2026-12-17 (`@lmstudio/sdk` 2.1.0, no server): the process ended in `triggerUncaughtException`.
- `@lmstudio/sdk` finds the daemon by `/lmstudio-greeting` on ports 41343, 52993, 16141, 39414 and 22931 (`dist/index.cjs:6801`, `:21486-21500`).
- `opencode-local-provider` 0.1.8 reads LM Studio's `/api/v0/models` on port 1234 (`dist/index.js:583-590`).
- Tests in `src/stored.test.ts` (unit 3): "LM Studio gives a model per GGUF quantization of a publisher's repo folder, and its loaded models from /api/v0/models" (two quantizations and an `mmproj` give two `Stored`; an in-process server lists two loaded models and one `not-loaded`: two `Served`, one that runs a quantization's `Stored`, one `unknown`), "LM Studio skips hidden publisher and repo folders and a repo folder with no model file", and "LmStudio: a models folder that is not there and a refused server give only a server-unreachable problem" (`ECONNREFUSED`, the process lives). The read is `servedFindings` of `src/server-lists.ts`, whose timeout, reset and non-HTTP cases `src/served.test.ts` proves.
