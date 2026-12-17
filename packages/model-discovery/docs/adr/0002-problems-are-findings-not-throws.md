# Problems are findings, not throws

Superseded in part on 2026-12-17 (#8876) for the errors of a file read and the abort. Every error that `@huggingface/gguf` throws with no errno `code` is `gguf-unparsed`; `ELOOP` is a part that went away, and `EDEADLK` joins `EACCES` and `EPERM` as `file-unreadable`, for a part and for a served `runs: { kind: 'file' }` path alike; an abort settles `list` at once with the signal's reason and leaves a stat or a read in flight behind ([README, Departure 15](../../README.md#departures-from-8876)).

Status: Accepted 2026-12-17 by Ezz (backlog #8876).

Decision-makers: the zukhruf session 1b97a075, from the generator semantics and the measurement below. Ezz agreed to yielded problems on 2026-12-17 (#8876, DESIGN AGREED).

A walk of a whole disk meets folders it cannot read. On the Mac mini on 2026-12-17 a full walk met 537 such folders in 9.8 s (#8876). A server that a host names can be down. These are facts about the machine. The next step for each is known: the CLI prints them, and a host still wants the models that the rest of the walk found. A throw from inside an async generator ends that generator, so a throw would lose every finding after the first unreadable folder. Today's code already keeps them as data (`report.ts:34`), and it drops one kind in silence: `probe.ts:154` returns `undefined` for a file that refuses a read.

## Decision

- A discoverer yields a `DiscoveryProblem` for each failure that the caller handles as data:
  - `folder-blocked { discoverer, path, seconds }`: an open folder made no progress for 15 s (today's `probe.ts:21`).
  - `folder-unreadable { discoverer, path, code }`: `EACCES`, `EPERM` off macOS, or `EDEADLK` (a dataless File Provider folder, `walk.ts:40`).
  - `file-unreadable { discoverer, path, code }`: a file that may be a model by its name refused the `stat` that tells whether it is one, as in a folder that lists but does not let the reader through (mode `r--`) ([README, Departure 21](../../README.md#departures-from-8876)).
  - `folder-protected { discoverer, path, remedy }`: on macOS, an `EPERM` from a folder read or a file `stat`. macOS gives `EPERM` when TCC or SIP refuses, and `EACCES` when the file mode refuses. `remedy` is the sentence of `@zukhruf/tcc`: `new FullDiskAccess().remedy(Client.responsibleFor(process.pid))` (tcc [ADR 0003](../../../macos/tcc/docs/adr/0003-full-disk-access-has-no-status-so-the-caller-preflights-its-own-paths.md), [ADR 0005](../../../macos/tcc/docs/adr/0005-the-remedy-names-the-client-and-the-pane-and-opening-the-pane-is-the-request.md)).
  - `server-unreachable { discoverer, origin, code }`: a fixed endpoint, or a listener that went away, refused or timed out.
  - `spotlight-off { discoverer, volume }`: `mdutil -s` says that Spotlight does not index the volume of the home folder, so `mdfind` would give nothing ([README, Departure 20](../../README.md#departures-from-8876)).
- The inventory adds its own problems: `file-unreadable { path, code }`, `gguf-unparsed { path, message }` and `runs-unresolved { served }`.
- Each catch names its expected codes. Any other error propagates, and the inventory rejects with it ([ADR 0001](./0001-a-discoverer-yields-findings-of-three-kinds-through-one-interface.md)).
- An abort of the signal rejects with the signal's reason.

## Considered Options

- **Throw the first failure.** The generator ends; 537 unreadable folders would stop the walk 537 times.
- **An error list beside a result, as OpenTelemetry's `ErrPartialResource`.** OTel returns a partial resource with one wrapped error. A host here acts on each problem by kind (print the path, print the remedy, mark the report partial), so each needs its own type.
- **A bare `folder-unreadable` with `EPERM` on macOS** (today). The user cannot act on an errno. The house-rules audit of 2026-12-17 (#8876, R11) asked for the TCC remedy.
- **`@zukhruf/tcc` `FullDiskAccess.preflight`.** It opens paths that the caller chose before the work. The walk learns about the folder from the read itself, so a second open adds nothing (EAFP).

## Consequences

- `models --json` gets the new problem kinds; `entry-without-file` becomes `runs-unresolved` ([README](../../README.md#who-uses-it)).
- On macOS the first `folder-protected` loads `node:ffi` (through `Client.responsibleFor`), and Node writes its `ExperimentalWarning` once. A process that runs with `--permission` and without `--allow-ffi` gets the error of `node:ffi`.
- SIP also gives `EPERM`. How many of the 537 folders are SIP and not TCC is not measured; Full Disk Access does not open a SIP folder.

## Confirmation

- ECMAScript: a `throw` inside an async generator completes it; the next `next()` gives `{ done: true }`.
- Mac mini, 2026-12-17: full walk 9.8 s, 1,171,894 entries, 24 models, 537 `folder-unreadable` (#8876).
- OpenTelemetry Go `resource.Detect` and `ErrPartialResource` (`sdk/resource/auto.go:46`).
- Tests in `src/disk-walk.test.ts` (unit 4): "a folder that refuses its read is one folder-unreadable problem for the topmost refused folder, and the models beside it are still found" (mode `000`, `EACCES`), "an abort rejects the walk with its reason and kills the walker" (with no kill on the abort, the walk of a thousand roots outlives the test's limit; a mutant with no kill failed an earlier, 5 s-bound form of the test). In `src/spotlight.test.ts`: "Spotlight with indexing disabled … gives a spotlight-off problem only when indexing is off", four cases of `mdutil -s` output. `folder-blocked` is tested through the clock input: "when every open folder has made no progress for 15 s on the clock, the walk ends with a folder-blocked problem for each" (`src/disk-walk.test.ts`).
- Tests in `src/served.test.ts` (unit 2), for `LlamaCppRouter` and `Omlx` each: "a fixed endpoint that refuses is a server-unreachable problem" (`ECONNREFUSED`), "a silent server is a server-unreachable problem after 2 s on the clock", "a server that answers … lists nothing and is no problem" (a 500 with a model list, a 200 that is not JSON, a JSON body that is no model list, bytes that are not HTTP), "an aborted signal rejects with its reason, and no request reaches the server", "an abort while a request waits rejects with its reason and closes the connection before the 2 s timer"; and "a server that resets the connection" (`ECONNRESET`) or "closes" it (`UND_ERR_SOCKET`), "a failure that is no absent server propagates", "servers asked at once give their findings in the order of their listeners".
