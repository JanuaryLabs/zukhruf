# @zukhruf/model-discovery

> **Built, published and accepted.** Every unit of the paper is built: the types, the classifier, `ModelInventory`, `ProcessListeners`, the eight discoverers and `defaultRoots` (units 1 to 4), and the package is public on npm since 2026-12-17. The design was agreed with Ezz on 2026-12-17, audited against the house rules (#8876), and Ezz accepted ADRs 0001 to 0009 on 2026-12-17. Each place where the paper differs from #8876 is listed in [Departures from #8876](#departures-from-8876), and each question left is in [Open for review](#open-for-review). The paper was written on 2026-12-17 from #8876, the prior-art research of 2026-12-17 and the two copies it replaces.

Find the local AI models of one machine. A **discoverer** reads one kind of source: the Hugging Face cache, Ollama, LM Studio, a llama.cpp router, the folders where apps keep models, a walk of the disk, or Spotlight. Each yields **findings**: a stored model with its files, a served model with what it runs, or a problem. `ModelInventory` merges the findings of the discoverers that the host gives into one **inventory**: each model once, known by the device and inode of its files, with every name that a source gives it, the servers that run it, and its format read from its bytes.

The package reads. It never downloads, loads, moves or deletes a model.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/model-discovery
```

```ts
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  DiskWalk,
  HuggingFaceCache,
  LlamaCppRouter,
  ModelInventory,
  Ollama,
  ProcessListeners,
  defaultRoots,
} from '@zukhruf/model-discovery';

const home = homedir();
const clock = globalThis;
const env = process.env;
const listening = {
  kind: 'listening',
  listeners: new ProcessListeners({ platform: 'darwin', clock, env }),
} as const;

const inventory = await new ModelInventory([
  new HuggingFaceCache({ cacheDir: join(home, '.cache/huggingface/hub') }),
  new Ollama({
    modelsDir: join(home, '.ollama/models'),
    endpoint: listening,
    clock,
  }),
  new LlamaCppRouter({ endpoint: listening, clock }),
  new DiskWalk({ roots: await defaultRoots('darwin'), clock, env }),
]).list(AbortSignal.timeout(120_000));

for (const model of inventory.models)
  console.log(
    model.names.map((name) => `${name.source} ${name.id}`).join(', '),
    model.files.map((file) => file.format).join('+'),
    model.servedBy.map((served) => served.origin).join(' '),
  );
console.log(inventory.problems.length, 'problems');
```

The output that the design asks for, on the Mac mini of 2026-12-17: the Hugging Face cache alone gives 6 models in 0.2 s; with `DiskWalk` over the default roots it gives 24 models after 1,171,894 entries in 9.8 s, with 537 folders that refused a read (#8876). LFM2.5-Audio is one model, not the 4 that the walk alone gives ([ADR 0003](./docs/adr/0003-an-owner-claim-beats-a-loose-claim.md)).

## Choose the discoverers

The host builds the list at its composition root. Every citation in this README of `servers.ts`, `owners.ts`, `walk.ts`, `probe.ts`, `roots.ts`, `formats/` or `layouts/` names a file of agent-plugin's models CLI before it moved onto this package; agent-plugin 9dd3e4d deleted them, so read them at `9dd3e4d^`. No discoverer has a default input ([ADR 0009](./docs/adr/0009-the-clock-the-environment-the-folders-and-the-platform-are-inputs-with-no-default.md)).

| Discoverer                                    | Claim | Stored from                                                                                                              | Served from                                                                                                                                                       |
| --------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HuggingFaceCache({ cacheDir })`              | owner | `models--*/snapshots/<commit>/`, `refs/` optional, as `huggingface_hub` `scan_cache_dir` ([ADR 0006])                    | none                                                                                                                                                              |
| `Ollama({ modelsDir, endpoint, clock })`      | owner | `manifests/*/*/*/*`, as Ollama globs them, each folder read with `readGlob`; the layers name the blobs                   | GET `/api/ps`; runs `{ kind: 'stored', source: 'Ollama', id }`                                                                                                    |
| `LmStudio({ modelsDir, endpoint, clock })`    | owner | `<publisher>/<repo>/:<QUANT>`                                                                                            | GET `/api/v0/models`, `state: 'loaded'` ([ADR 0007])                                                                                                              |
| `LlamaCppRouter({ endpoint, clock })`         | none  | none                                                                                                                     | GET `/v1/models`; runs from `status.args` `--model`/`-m` or preset `model =`                                                                                      |
| `Omlx({ endpoint, clock })`                   | none  | none                                                                                                                     | GET `/v1/models` of oMLX (the former `servers.ts:7`); status `unreported`; an `id` that starts with `/` runs that model folder (`kind: 'folder'`), else `unknown` |
| `AppFolders({ home, applications })`          | owner | the table of app folders below, and the models inside each `<App>.app/` under `applications` (the former `owners.ts:22`) | none                                                                                                                                                              |
| `DiskWalk({ roots, clock, env })`             | loose | a walk of each root in a child process that the package can kill                                                         | none                                                                                                                                                              |
| `Spotlight({ home, clock, env })`, macOS only | loose | `mdfind -onlyin <home>` for the model extensions                                                                         | none                                                                                                                                                              |

[ADR 0006]: ./docs/adr/0006-the-hugging-face-cache-source-scans-as-huggingface-hub-does-until-huggingface-hub-keeps-repos-with-no-refs.md
[ADR 0007]: ./docs/adr/0007-lm-studio-is-read-through-its-rest-api-not-its-sdk.md

The table of `AppFolders`, relative to `home`. Today's `owners.ts` rows, the rows of #7593, and elt's `Application Support/*/models` glob. A folder that does not exist is skipped, so one table serves macOS and Linux.

| Folder under `home`                                                                            | Source          | From                               |
| ---------------------------------------------------------------------------------------------- | --------------- | ---------------------------------- |
| `.omlx/`                                                                                       | oMLX            | `owners.ts:3`                      |
| `Library/Application Support/hex/`                                                             | Hex             | `owners.ts:4`                      |
| `models/handy/`, `Library/Application Support/com.pais.handy/models/`                          | Handy           | `owners.ts:5`                      |
| `.cache/huggingface/transformers-js/`                                                          | transformers.js | `owners.ts:7`                      |
| `.cache/memory-curator/`                                                                       | memory-curator  | `owners.ts:8`                      |
| `Library/Application Support/Dia/`                                                             | Dia             | #7593                              |
| `Library/Application Support/Google/`                                                          | Google Chrome   | #7593                              |
| `.agent-browser/profiles/*/`                                                                   | agent-browser   | #7593                              |
| `Library/Group Containers/group.com.apple.*/`, `Library/Trial/`, `Library/Caches/com.apple.*/` | macOS           | #7593                              |
| `Library/Application Support/Codex/`                                                           | Codex           | #7593                              |
| `Library/Application Support/<app>/models/`, for any other `<app>`                             | `<app>`         | elt `#kept` (gone in elt 287e9c34) |
| `Models/<app>/`, for any other `<app>`                                                         | `<app>`         | elt `#kept` (gone in elt 287e9c34) |
| a model file directly in `Models/`                                                             | Models          | elt `#kept` (gone in elt 287e9c34) |

The Hugging Face, Ollama and LM Studio rows of `owners.ts` leave the table: their own discoverers read them. A row matches with the case of the volume: on macOS `~/Models/handy` is Handy's `~/models/handy` (`owners.ts:16`).

## Give a server's address

A served discoverer takes an `Endpoint`:

- `{ kind: 'fixed', origin: 'http://127.0.0.1:11434' }`: one server. A refused or silent server is a `server-unreachable` problem.
- `{ kind: 'listening', listeners }`: each listener of the discoverer's own programs (`ollama`; `lm studio`, `lms`; `llama`, `llama-server`; `omlx`), at the address it listens on: `*` and `0.0.0.0` are asked at `127.0.0.1`, `[::]` at `[::1]`, and `[::1]` or a specific address as it is. A port with an IPv4 and an IPv6 listener is asked once, at `127.0.0.1`. No listener is no problem: the server does not run. `ProcessListeners` leaves out a listener whose parent is another listener, such as the child server of a llama.cpp router ([ADR 0008](./docs/adr/0008-listening-servers-are-found-by-the-package-with-its-own-lsof-and-ss-parse.md)).

Each request waits at most 2 s on the discoverer's clock.

## Read the findings of one discoverer

A host that needs no merge reads one discoverer:

```ts
for await (const finding of new HuggingFaceCache({ cacheDir }).discover(signal))
  if (finding.kind === 'stored') console.log(finding.id, finding.parts.length);
```

- A `Stored` has `source`, `id`, `claim` and `parts`, at least one. Each part has a `path` and a `role`: `model`, `projector`, `adapter`, `tokenizer` or `vocoder` (glossary, "Role"). The source that knows the layout groups the parts: Ollama by the manifest's layers, the Hugging Face cache by revision and GGUF quantization with its `mmproj`, `tokenizer-` and `vocoder-` files and each whisper.cpp `ggml-<size>.bin` alone, `DiskWalk`, `Spotlight` and `AppFolders` by a folder with `config.json`, a set of shards `*-00001-of-0000N.*` and an ONNX graph with its external data (the former `layouts/model-folder.ts`, `layouts/single-file.ts`), and, since #9934, the three graphs of a transducer as [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/blob/master/sherpa-onnx/kotlin-api/OfflineRecognizer.kt) names them, `encoder<training>`, `decoder<training>` and `joiner<training>` with `.onnx` or `.int8.onnx`, and as third-party exports name them, with `.int4`, `.fp16` or `.ort`: the three in one folder, in every precision, are one model with the name of the folder, or `<folder><training>` where the folder holds several. A set that lacks one of the three stays a model per file. Since #10781, when two folders would give models of one name, the models of each add the folders above it until the names differ: transducers in `a/zipformer/exp/` and `b/zipformer/exp/`, where [icefall](https://github.com/k2-fsa/icefall/blob/master/egs/librispeech/ASR/zipformer/train.py) writes a training, are `a/zipformer/exp` and `b/zipformer/exp`, and the only one is `exp`. So the id of such a model changes when a folder of the same name comes or goes, also when the inventory lists no model of that folder: its files are no model, or an app owns them ([ADR 0010](./docs/adr/0010-when-two-folders-would-give-two-models-one-name-the-models-add-the-folders-above-them.md)). Folders that reach the same files, through hard links, links or a second mount, hold one model, and it has one name. The rule holds for each model that has the name of its folder (one with `config.json`, the only set of shards, a transducer), among the folders that one `DiskWalk`, one `Spotlight` or one folder of `AppFolders` reads. A model that has the name of its files keeps it.
- A `Served` has `source`, `origin`, `name`, `status` and `runs`.
- A `DiscoveryProblem` names the `discoverer` and the fact ([ADR 0002](./docs/adr/0002-problems-are-findings-not-throws.md)).

## Merge the findings into an inventory

`new ModelInventory(discoverers).list(signal)` reads every discoverer at once, then merges:

1. Each part gets one bigint `stat`. Its `(dev, ino)` is the file's identity; `realpath` gives `realPath` for display ([ADR 0004](./docs/adr/0004-a-file-is-known-by-its-device-and-inode.md)).
2. A loose part that an owner also names leaves its loose `Stored`. Two `Stored` with the same `model` files are one `Model` with both names; a `Stored` whose source and id the model already has adds no name ([ADR 0003](./docs/adr/0003-an-owner-claim-beats-a-loose-claim.md)).
3. Each file is classified once, from its bytes ([ADR 0005](./docs/adr/0005-classification-reads-the-bytes-and-stores-never-declare-a-format.md)). A part that is no model format leaves its `Stored`; a `Stored` with no `model` part left is not a model.
4. Each `Served` goes to one place: the `servedBy` of the model it runs, or `unattached` when its runs is `unknown`, or a `runs-unresolved` problem when no model matches. A `runs` of `kind: 'file'` joins the model of that file; `kind: 'stored'` joins the model that the same discoverer instance stored under that source and id; `kind: 'folder'` (oMLX) joins the first model one of whose files lies under that folder, by real paths and whole path segments.

`models` are sorted by the id of their first name. `problems` keep the order of the discoverers, then the inventory's own.

## Read the format of a model file

`ModelFile` is a union by `format`. Only `gguf` has `architecture` (from `general.architecture`), `quantization` (from `general.file_type`) and `name` (from `general.name`), the last two when the file has them:

```ts
const speech = inventory.models.filter((model) =>
  model.files.some(
    (file) =>
      file.role === 'model' &&
      ((file.format === 'gguf' && transcribing.has(file.architecture)) ||
        file.format === 'ggml'),
  ),
);
```

## Read an inventory from another process

An inventory is plain JSON, so a program can print it and another can read it. `inventory` is the [zod](https://zod.dev) schema of `Inventory`, and the types are inferred from it ([ADR 0011](./docs/adr/0011-the-inventory-is-defined-by-one-zod-schema-which-the-package-exports.md)):

```ts
import { inventory } from '@zukhruf/model-discovery';

const read = inventory.safeParse(JSON.parse(stdout));
if (read.success) console.log(read.data.models.length);
else console.error(read.error.issues.map(({ path }) => path.join('.')));
```

A host that prints more beside the inventory spreads its keys: `z.object({ host: z.string(), ...inventory.shape })`.

- The keys keep the order that `ModelInventory.list` gives them, so an inventory that is read and printed again is the same JSON, byte for byte.
- A key that the reader's release does not know is dropped: a later release can add a key.
- A value outside a closed set is refused: a new `kind` of problem, `format`, `role` or `status`. The two processes then need releases that know it.
- Each issue names the path of the fault and what the schema expects there, and no value: `Invalid discriminator value. Expected 'folder-blocked' | …` at `problems.0.kind`. The error of `JSON.parse` is not the schema's: V8 quotes a piece of the text in it.
- The models, the served models, the problems and their lists are frozen, as their types are `readonly`.

## Call → what happens underneath

| Call                                                    | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inventory.list(signal)`                                | `ErrGroup` of `@zukhruf/async` reads each discoverer's iterable at once. The first throw aborts the others and rejects `list` with it. Then the merge above; the GGUF headers are read 16 at a time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `HuggingFaceCache#discover`                             | `readdir` of `cacheDir`, each `models--*` folder or link by name: every file under `refs/` when it is there (`ENOENT` is no ref), its path under `refs/` the ref's name, then each `snapshots/<commit>/` read at any depth (`readdir` recursive; a link is a file). One `Stored` per revision and GGUF quantization (`.gguf` by name), one per whisper.cpp file `ggml-<size>.bin` (`<repo>:<size>`), and one of the other files (`quantizations` of `src/quantizations.ts`). The revision of `refs/main` has the bare repo id, one that only other refs name `@<ref>`, and one that no ref names `@<short commit>`. A comment names huggingface.js PR #2989 and #8807: the scan becomes `scanCacheDir` of `@huggingface/hub` when it keeps a repo with no `refs/`.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `Ollama#discover`                                       | `readGlob(modelsDir, 'manifests/*/*/*/*')` (`src/folder-tree.ts`: `readdir` of each folder that a `*` segment reads, its failure through `folderProblem`, where `fs.glob` swallows it), each manifest parsed with zod; layers of the media types `…image.model`, `…image.projector`, `…image.adapter` become parts at `blobs/sha256-<hex>`. Then `servedFindings` (below) with GET `/api/ps` by `fetch`, as `LmStudio` asks its list (Departure 22).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `LmStudio#discover`                                     | `readdir` of `modelsDir` and of each publisher folder; each `<publisher>/<repo>/` read at any depth in this process, its candidates grouped by `quantizations`, as a Hugging Face revision: one `Stored` per GGUF quantization, `mmproj*` a `projector` of the first. Then `servedFindings` with GET `/api/v0/models` by `fetch`; each `state: 'loaded'` entry is served, `runs: { kind: 'stored' }` when its `id` is the id of one of those `Stored`, else `unknown`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `LlamaCppRouter#discover`                               | `servedFindings` with GET `/v1/models`. `status.value` and `status.failed` give the status; `--model`/`-m` in `status.args`, then `model =` in `status.preset`, then an `id` that starts with `/` give `runs: { kind: 'file' }` (the former `servers.ts:140-148`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `Omlx#discover`                                         | `servedFindings` with GET `/v1/models`. Each `id` is a served model with the status `unreported`; an `id` that starts with `/` gives `runs: { kind: 'folder' }`, which `ModelInventory` joins to the model one of whose files lies in that folder, by real paths.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AppFolders#discover`                                   | `readGlob` of each row under `home`, in the order of the table; a match whose real path lies inside the real path of a folder that an earlier row matched is skipped, so the `*/models` row comes last. A match that is a file is a model of its own, of the folder that holds it (a model file directly in `~/Models` is a model of `Models`) or of the row's named app. Each match and each `<App>.app` in `applications` is read breadth first with `opendir` in this process: a model extension at any size, else no extension or `.bin`, `.dat`, `.model`, `.weights` from 1 MiB (the former `walk.ts` candidates); a `.mlmodelc` or `.mlpackage` folder is a part; a link is judged by its target and never walked into; on macOS a file with no blocks and a size above 0 (dataless) is no candidate. The candidates are grouped by `groupTree` of `src/folder-tree.ts`: as the former `layouts/model-folder.ts` and `layouts/single-file.ts`, and a transducer as one model.                                                                                                                                                                                                            |
| `DiskWalk#discover`                                     | `new Command(process.execPath, [walker, ...roots], { env: { ...env, UV_THREADPOOL_SIZE: '64' }, clock })` of `@zukhruf/process`, where `walker` is `walker.ts` or `walker.js` beside the module of `DiskWalk` (`walker${extname(import.meta.filename)}`: `src/walker.ts` from the source, `dist/walker.js` from the build). The walker reads 32 folders at once with `readFolder` of `src/folder-tree.ts`, the read of `AppFolders`, skips a folder on another device than its root, and writes JSON lines (`src/walk-events.ts`, parsed with zod): `start`, `progress` at most once a second, `listed` with the folder's candidates and the files that refused their `stat`, `refused` with its code, `done`; a root's `stat` is a step of its visit, so a root whose `stat` hangs is an open folder. A line that a kill cut is dropped; the lines before it stand. A folder that makes no progress for 15 s on the clock is blocked; when every open folder is blocked, or the signal aborts, the package sends SIGKILL to the walker's group (the former `probe.ts:44-151`). The findings come after the walker ends: the problems, then the candidates grouped as `AppFolders` groups them. |
| `Spotlight#discover`                                    | `df -P <home>` gives the volume (what follows the capacity field of its last line, since the file system and the mount point may hold a space); `mdutil -s <volume>`: a line `Indexing disabled.` or `Indexing and searching disabled.` is a `spotlight-off` problem and nothing more, since `mdfind` gives the same empty output for no match and for indexing off (#7694). Else `mdfind -onlyin <home>` with `kMDItemFSName == "*.gguf"c \|\| …` for each model and ambiguous extension and Core ML folder (elt's `#indexed`, `speech-models.ts:73`); each path is kept once, by the candidate rule of a folder read (a path inside a Core ML folder is not, nor a Core ML name that is a file), a path whose `stat` refuses is `file-unreadable`, and `config.json` beside a candidate or one folder up is asked with `stat`. Off macOS `mdutil` is not on the PATH, and `discover` rejects with the `StartError` of `@zukhruf/process`.                                                                                                                                                                                                                                                     |
| `servedFindings` (internal, the served discoverers)     | The origins of the endpoint asked at once (`ErrGroup.map`), each request within 2 s on the clock; `server-unreachable` for `ECONNREFUSED`, `ECONNRESET`, `UND_ERR_SOCKET` and `TimeoutError`; nothing listed for an answer that is not HTTP, not a 2xx, not JSON or not the discoverer's schema. Each discoverer gives its programs, its `request` and how one list becomes `Served` findings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ProcessListeners#list(programs, signal)`               | `lsof -nP -iTCP -sTCP:LISTEN +c 0 -Fpcnt` or `ss -ltnpH`, then `ps -o pid=,ppid=` when two listeners or more match. lsof prints the wildcard of both families as `*`; its `t` field `IPv6` makes it `[::]`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| an `EPERM` from a folder read or a file `stat` on macOS | `new FullDiskAccess().remedy(Client.responsibleFor(process.pid))` of `@zukhruf/tcc`, for each such folder or file; the problem is `folder-protected`. `EACCES`, `EDEADLK` (matched by its errno number: libuv gives it no `code`) and `EPERM` off macOS are `folder-unreadable` for a folder and `file-unreadable` for a file; `ENOENT` and `ENOTDIR` are a folder that is not there, and are skipped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `break` out of a `discover` loop                        | The generator's `return()` runs; `DiskWalk` kills its walker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Errors

| Error                                  | When                                                                                                                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the signal's reason                    | The caller's signal aborted. `DiskWalk` has sent SIGKILL to its walker first.                                                                                     |
| `ExitError` (from `@zukhruf/process`)  | `lsof`, `ss`, `ps`, `df`, `mdutil`, `mdfind` or the walker ended with an exit code that the package does not expect (lsof's 1 and ps's 1 are expected).           |
| `Error` `df -P printed no mount point` | `Spotlight` found no capacity field (`<n>%`) in the last line of `df -P <home>`, so it cannot name the volume to ask `mdutil`.                                    |
| `StartError` (from `@zukhruf/process`) | A program is not on the PATH of `env`: `mdutil` off macOS, so `Spotlight` fails there.                                                                            |
| any other error                        | A failure that says nothing about the models: an errno that no step expects (`EIO`), a `node:ffi` load refused by `--permission`, a bug. It propagates unchanged. |

A folder that refuses a read, a blocked folder, Spotlight that does not index the home's volume, a server that does not answer, a file that refuses a read, a GGUF header that does not parse and a served model whose file is not found are problems in the inventory, not errors ([ADR 0002](./docs/adr/0002-problems-are-findings-not-throws.md)).

## What the package does not do

- **It does not watch.** `list` reads once. A host that needs changes calls it again.
- **It does not reach other machines.** The SSH fan-out, the fleet report and the table stay in the agent-plugin CLI, which runs a bundle on each host. A remote host is not a source.
- **It does not download, load or delete a model.** Ollama, LM Studio, `hf` and the apps do.
- **It does not read the Hugging Face cache path from the environment.** The host gives `cacheDir`, for example from `getHFHubCachePath()` of `@huggingface/hub` ([ADR 0009](./docs/adr/0009-the-clock-the-environment-the-folders-and-the-platform-are-inputs-with-no-default.md)).
- **It does not run on Windows in the first release.** `ProcessListeners` reads `lsof` and `ss`.

## Now, later, never

| Now (first release)                                                                                                                                | Later (when a consumer needs it, and the leaders show the shape)                                       | Never                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| `Discoverer`, the eight discoverers, `ProcessListeners`, `defaultRoots`, `ModelInventory`, the finding and inventory types, the schema `inventory` | `scanCacheDir` of `@huggingface/hub` in `HuggingFaceCache`, when huggingface.js PR #2989 ships (#8807) | Watch mode                              |
| The eight formats of the former `formats/`, `litertlm` (since #9930), and GGUF architecture, quantization and name through `@huggingface/gguf`     | Discoverers for Jan (`model.yml`), GPT4All, Msty, llamafile, Llama.app (port 9931)                     | SSH fan-out, a fleet report, a table    |
| `darwin` and `linux`                                                                                                                               | Windows (`netstat -ano` in place of `lsof`/`ss`)                                                       | A remote host as a source               |
| The `AppFolders` table above                                                                                                                       | A FUSE or network volume rule, after a measurement of its inode numbers                                | Downloading, loading or deleting models |

## Departures from #8876

Each place where this paper differs from #8876 (DESIGN AGREED, HOUSE-RULES AUDIT) or from the brief of 2026-12-17, and why.

1. **The source names the store, not the discoverer.** `Stored.source` and `Served.source` are `Hugging Face`, `Ollama`, `Hex`…; problems carry `discoverer` (the discoverer's `name`). `AppFolders` reports one source for each app of its table, so a source per discoverer would lose today's `Model.owner`.
2. **`ModelInventory` takes no clock.** It waits on no timer. The discoverers that wait take one: `DiskWalk`, `Spotlight`, `ProcessListeners`, and the served discoverers for their 2 s request timeout (today's `servers.ts:154`) ([ADR 0009](./docs/adr/0009-the-clock-the-environment-the-folders-and-the-platform-are-inputs-with-no-default.md)).
3. **`env` is a required input** of `DiskWalk`, `Spotlight` and `ProcessListeners`: `Command` of `@zukhruf/process` requires it.
4. **`HuggingFaceCache` scans the cache itself now**, where the house-rules audit (R12) gated it on `scanCacheDir` and #8807. The brief of 2026-12-17 chose the own scan with a named exit ([ADR 0006](./docs/adr/0006-the-hugging-face-cache-source-scans-as-huggingface-hub-does-until-huggingface-hub-keeps-repos-with-no-refs.md)).
5. **The role `model`, not `weights`**, and five roles: Ollama's media type is `application/vnd.ollama.image.model`; `adapter`, `tokenizer` and `vocoder` join, as R3 asked.
6. **`claim: 'owner' | 'loose'`** in place of `authority: 'owner' | 'scanner'`, after LocalAI's "loose files".
7. **The TCC problem is `folder-protected { path, remedy }`**, with the sentence of `@zukhruf/tcc` (the npm name; its folder is `packages/macos/tcc`). TCC gives `EPERM` and the file mode gives `EACCES`, so `EPERM` on macOS is the test. tcc names no folder service (Desktop, Documents, App Data), so the remedy is Full Disk Access, which covers them all.
8. **Two inventory problems more**: `gguf-unparsed { path, message }` for a header that `@huggingface/gguf` cannot parse (it has no error code, `speech-models.ts:83-86`), beside `file-unreadable { path, code }`. `entry-without-file` becomes `runs-unresolved { served }`.
9. **The walk's numbers leave the result.** `HostReport.walk` (`roots`, `entries`, `seconds`) is a fact of one discoverer, not of the models; the CLI measures its own time.
10. **The walker is a file of the package.** `DiskWalk` starts `node <package>/walker.js`; today `host.ts` starts itself with `walk`. A host that bundles the package emits the walker as a second entry beside its bundle.
11. **The `Ollama`, `hf-hub` layouts move into their discoverers; the `model-folder` and `single-file` groupings stay** for `DiskWalk`, `Spotlight`, `AppFolders` and `LmStudio`. Without the `Ollama` discoverer, a walk shows Ollama's blobs as loose `sha256-…` models.
12. **One `Stored` per Hugging Face revision**, with `@<commit>` for a revision that no ref names, as `scan_cache_dir` reports revisions. Today the blobs of all revisions join one model.
13. **Discoverer names are fixed per class** (`hugging-face-cache`, `ollama`, `lm-studio`, `llama-cpp-router`, `app-folders`, `disk-walk`, `spotlight`).

14. **Decided in review, 2026-12-17 (main session):** (a) an `Omlx({ endpoint, clock })` discoverer keeps today's oMLX served entries (`servers.ts:7`); dropping them would lose what a source finds today. (b) `AppFolders` takes `applications` and reads the models inside each `<App>.app/` as owner claims of that app (`owners.ts:22`). (c) A `runs: { kind: 'stored' }` resolves only against the `Stored` findings of the same discoverer instance, so two `Ollama` instances never join across.

15. **Decided in review of unit 1, 2026-12-17 (main session):** (a) every error that `@huggingface/gguf` throws with no errno `code` is `gguf-unparsed { message }`, and an error with one goes the errno route; (b) only a regular file is opened, so a FIFO, a socket or a device is no model; (c) an abort settles `list` at once with the signal's reason, and a stat or a read in flight is left behind; (d) the names of a model are in a canonical order (by source, then by id, by UTF-16 code units; no key for the claim, because the owner filter leaves no model with both an owner and a loose name), and `ModelFile.path` comes from the same order, so the order of the discoverers changes nothing ([ADR 0003](./docs/adr/0003-an-owner-claim-beats-a-loose-claim.md)); (e) `ELOOP` is a part that went away and `EDEADLK` is `file-unreadable`, for a part and for a served `runs: { kind: 'file' }` path; (f) the `._` AppleDouble guard holds for every rule that reads only the name, Core ML as well as ONNX external data.

16. **Decided in unit 2, 2026-12-17 (implementer, for review):** (a) `LlamaCppRouter` names the source `llama.cpp`; `Omlx` names it `oMLX`, is the discoverer `omlx` and asks the listeners of the program `omlx`, as today's program set does (`servers.ts:7`); (b) each `Omlx` served model is `loaded`: oMLX's list has no status, and today's code gives `loaded` to an entry with none (`servers.ts:198`); (c) a `server-unreachable` problem has one of four codes: `ECONNREFUSED`, `ECONNRESET`, `UND_ERR_SOCKET` (undici: the server closed the connection before it answered) and `TimeoutError` (2 s on the clock, for the answer and its body); any other failure of `fetch`, such as a name that does not resolve, propagates; (d) an answer that is not a 2xx, not JSON or not the schema lists nothing and is no problem, as today (`servers.ts:150-175`); (e) a socket that `ss` shows with several processes gives a listener for each of them; (f) a `listening` endpoint asks each port once, and a discoverer asks its servers at once (`ErrGroup.map`).
17. **Ruled in the review of unit 2, 2026-12-17 (Ezz, through the main session):** (a) an answer whose bytes are not HTTP (undici's `HTTPParserError`, `HPE_*`) is treated as a non-JSON answer: nothing is listed and it is no problem, since it is not a model server; this replaces the throw of 16(c) for it. (b) A `Listener` carries its local address and a `listening` endpoint builds the origin from it: `*`, `0.0.0.0` and `[::]` are asked at loopback (`127.0.0.1`, or `[::1]` for an IPv6 wildcard alone), `[::1]` and a specific address stay; this replaces `http://127.0.0.1:<port>` for every listener, which reported a server bound to `::1` as `server-unreachable`. (c) `Runs` has the variant `{ kind: 'folder'; path }`: `Omlx` gives it for an `id` that is a path, since oMLX's ids are model folders, and `ModelInventory` joins it to the first model one of whose files lies in that folder, by real paths and whole path segments (`/a/b` does not hold `/a/bc/x`), else `runs-unresolved`. (d) `Status` has `unreported` for a server whose list gives no state; `Omlx` uses it, which replaces 16(b); `LlamaCppRouter` keeps `loaded` for an entry with no status, as a lone llama-server gives. (e) A `status.value` outside llama.cpp's four is `unreported`, so it no longer rejects the list. (f) The read of `/v1/models` is two copies, in `LlamaCppRouter` and `Omlx`, with a ledger in [docs/copied-code.md](./docs/copied-code.md): the extraction of `served()` at the second place broke the Rule of Three. A fix to one is made in both and the commit names both files; the third served discoverer extracts it. The `ss` and `ps` stand-ins of `src/process-listeners.test.ts` and `src/served.test.ts` are two copies in the same ledger.

18. **Decided in unit 3, 2026-12-17 (implementer, for review):** (a) the read of a server's list is one internal function, `askServers` (`src/server-lists.ts`; 19(a) moves the rest of `discover` into `servedFindings`), used by `LlamaCppRouter`, `Omlx`, `LmStudio` and `Ollama`: `LmStudio` was the third place of the copy that 17(f) recorded, so the copies are gone. Each discoverer gives its path, schema and `request`; `Ollama`'s `request` is `ps()` of npm `ollama`, whose `fetch` turns an answer that is not a 2xx into nothing before the client's `checkOk`, which would `console.log` on a body that is not JSON. (b) `folder-protected` asks `process.platform`, not a `platform` input: TCC judges the process that reads, so the fact is this process's own (ADR 0009 keeps `platform` for `ProcessListeners` and `defaultRoots`); the remedy is built for each protected folder, not cached. (c) A revision that no ref names is `org/repo@<first 7 characters of the commit>`, git's short form; every file under `refs/` at any depth (`refs/pr/1`) names its commit (19(d) gives a revision that only other refs than `main` name its own id). (d) `HuggingFaceCache` gives the non-GGUF files of a revision as one `Stored` with every file (`config.json`, `README.md`…), and the inventory drops the parts that are no model format (ADR 0005); a revision with only `mmproj-`, `tokenizer-` or `vocoder-` GGUFs keeps them as `model` parts, as `layouts/hf-hub.ts` keeps projectors alone. (e) `LmStudio` gives the models of each `<publisher>/<repo>/` folder, its candidates at any depth, grouped as a Hugging Face revision (19(e) replaced one `Stored` per folder); only an entry with `state: 'loaded'` is served, with `status: 'loaded'` (ADR 0007), and its `runs` is `stored` only when its `id` equals a folder id of the same instance. (f) `Ollama` lists `ps()` entries as `loaded` (ps lists the models in memory), with `runs: { kind: 'stored', source: 'Ollama', id: name }`; a manifest that is not JSON or not the schema is skipped, and a folder at the manifest's depth (`EISDIR`) is no manifest. (g) `AppFolders` and `LmStudio` read folders with the candidate rule of today's `walk.ts` (a model extension at any size, else no extension or an ambiguous one from 1 MiB), so the inventory never reads the head of every file of Chrome's profile; the rule lives in `src/folder-tree.ts`, which `DiskWalk` and `Spotlight` will import. `AppFolders` sorts the matches of a row and the candidates of a tree, so its findings have one order on every file system. (h) An `AppFolders` row skips a match inside a folder that an earlier row matched, so `Library/Application Support/com.pais.handy/models` is Handy's, not `com.pais.handy`'s. (i) `ProcessListeners` asks lsof for its `t` field (`-Fpcnt`): lsof prints the IPv6 wildcard as `*`, and `t` `IPv6` makes it `[::]`, which a `listening` endpoint asks at `[::1]`.

19. **Ruled in the review of unit 3, 2026-12-17 (Ezz, through the main session):** (a) the served half of `discover` (the `askServers` call and the loop over its answers) was in four discoverers, so it is one internal generator, `servedFindings` (`src/server-lists.ts`): each discoverer gives its programs, its `request` and a `served(list, origin)` that turns one list into `Served` findings; `askServers` is private to it. (b) `EDEADLK` is matched by its errno number (`-os.constants.errno.EDEADLK`) in `folderProblem` and in the inventory's `unreached`: libuv has no name for it, so a match by `code` never fired; the two copies are in [docs/copied-code.md](./docs/copied-code.md). (c) `Ollama`'s manifests and `AppFolders`' wildcard rows are read with `readGlob` of `src/folder-tree.ts`, not `fs.glob`, which gives nothing for a folder that refuses its read: such a folder is now `folder-unreadable` or `folder-protected`, as in `HuggingFaceCache` and `LmStudio`. A `*` matches no name that starts with `.`. (d) Only the revision that `refs/main` names has the bare repo id; a revision that other refs name is `<repo>@<ref>`, with `main` first when it is among them, else the first ref by code units (`org/repo@refs/pr/1`); a revision that no ref names stays `<repo>@<short commit>`. (e) `LmStudio` groups each `<publisher>/<repo>/` folder as `HuggingFaceCache` groups a revision, with the same function (`quantizations` of `src/quantizations.ts`): a model `<publisher>/<repo>:<QUANT>` per GGUF quantization with the `mmproj` GGUF as its `projector`, and one model `<publisher>/<repo>` of the other model files; this replaces 18(e)'s one `Stored` per folder. (f) A `models--*` folder that is a link is read, as `scan_cache_dir` does. `AppFolders` compares the real paths of its matches when it skips a folder that an earlier row matched, and a match that is not there is skipped. Its row type is a union of a row that names its app and a row whose app is the match's parent folder. On macOS a regular file with no blocks and a size above 0 (a dataless File Provider file) is no candidate of a folder read, and the inventory does not read its head: it is `file-unreadable` with the code `EDEADLK` (`dataless` of today's `walk.ts`).

20. **Decided in unit 4, 2026-12-17 (implementer, for review):** (a) `Spotlight` asks `mdutil -s` on the volume of `home` (the last field of `df -P <home>`) before `mdfind`, a predicting check kept on purpose: `mdfind` exits 0 with no output both for no match and for indexing off, so a trial cannot tell them apart (#7694). `Indexing disabled.` or `Indexing and searching disabled.` is the new problem `spotlight-off { discoverer, volume }`, and `mdfind` is not asked. Off macOS `mdutil` is not on the PATH, and `discover` rejects with the `StartError` of `@zukhruf/process` that names it; there is no `platform` input, so a test runs `Spotlight` on Linux with stand-ins. (b) `Spotlight` asks `mdfind` for every name suffix that can make a candidate (the model extensions, the ambiguous `.bin`, `.dat`, `.model`, `.weights`, and `.mlmodelc`, `.mlpackage`) and keeps a path by the candidate rule of a folder read, so a `.bin` under 1 MiB is not a model; `config.json` and the folder that holds only folders are asked with `stat` and `readdir` of the candidates' folders, so the grouping is the one of a folder read. (c) The walker and the in-process read of `AppFolders` and `LmStudio` share one function, `readFolder` of `src/folder-tree.ts`: `.git` is skipped, hidden folders are read (`~/.cache` holds models), a link is never walked into, a Core ML folder is a part, and a file system that gives no type in its listing is asked with `lstat` (today's `walk.ts`). The walker keeps its own rule of today: a folder on another device than its root is a mount point and is skipped. A link candidate keeps the link's path, as a folder read keeps it; today's walk gave the target with the link's name. (d) The walker's entry is `src/walker.ts` (`dist/walker.js`), found beside the module of `DiskWalk` by `walker${extname(import.meta.filename)}`, as `@zukhruf/git-hooks` finds its worker; it is started with no `execArgv` of the host. A host that bundles `DiskWalk` emits the walker beside its bundle with the bundle's extension (`walker.mjs` beside `probe.mjs`). (e) `DiskWalk` yields its findings after the walker ends, so a consumer that waits never stalls the walker's pipe into a false `folder-blocked`. (f) Three gaps that the migration map of elt `SpeechModels` found: `GgufFile` has `name` from `general.name` (elt's title, `speech-model.ts:57`); `AppFolders` has a row `Models/<app>/`, whose app is the matched folder's own name (elt's `Models/**`, `speech-models.ts:65`); and `quantizations` gives each whisper.cpp `ggml-<size>.bin` as a model `<repo>:<size>` of its own, in a Hugging Face revision and an LM Studio repo folder, not as a file of the repo's one model of its other files.

21. **Ruled in the review of unit 4, 2026-12-17 (Ezz, through the main session):** (a) a file that may be a model by its name and whose `stat` refuses (`EACCES`, `EPERM`, `EDEADLK`), a regular file or a link, is the problem `file-unreadable { discoverer, path, code }`, or `folder-protected` for an `EPERM` on macOS as a folder's is, in `DiskWalk`, `Spotlight`, `AppFolders` and `LmStudio`; it was dropped with no problem, so a folder that lists but does not let the reader through (mode `r--`) lost its models silently. A link that leads nowhere or in a loop is still no candidate and no problem. (b) A model file directly in `~/Models` is an owner model of its own with the source `Models` (Ezz's own store), named after the file; a folder under `~/Models` stays an app folder named by itself. In general a match of an `AppFolders` row that is a file is a model of the folder that holds it, or of the row's named app. (c) The reviewer's other findings: `DiskWalk` drops a last line that a kill cut and keeps the lines before it; `Spotlight` takes the mount point after the capacity field of `df -P`, so a file system or mount point with a space is read whole; the walker's `stat` of a root is a step of the root's visit (`start` before it, `done` after it), so a root whose `stat` hangs is an open folder that can be `folder-blocked`; the walker's subpath export is named under Who uses it.

22. **Removed after the release, 2026-12-17 (remove-code):** `Ollama` asks GET `/api/ps` with `getJson` of `src/server-lists.ts`, as `LmStudio` asks its list, and the package no longer depends on npm `ollama`. Its `ps()` is one GET and `response.json()` (`ollama` 0.6.4 `dist/browser.mjs:481`); it needed a `fetch` that turned an answer that is not a 2xx into an error of the package's own, so that its `checkOk` (`:51-74`) never wrote `console.log` lines into a host's `--json` output. This replaces the npm `ollama` half of 18(a).

## Open for review

- **The ids that servers give.** Ollama's `/api/ps` name must equal the manifest name (`layouts/ollama.ts:26`), and LM Studio's `/api/v0/models` id must equal the folder id, or the served model is `runs-unresolved`. Both are unmeasured.
- **SIP and TCC.** How many of the 537 `EPERM` folders on the Mac mini SIP keeps, where Full Disk Access does not help.
- **`(dev, ino)` on FUSE and network volumes** (#8876 Open, R3).

## Who uses it

| Consumer                                | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Record                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| agent-plugin `apps/personal/cli/models` | Since agent-plugin 9dd3e4d, `host.ts` composes `HuggingFaceCache`, `Ollama`, `LmStudio`, `LlamaCppRouter`, `Omlx` and `AppFolders`, and `DiskWalk` over `defaultRoots(platform)` unless roots are given (Ezz, 2026-12-17: the CLI default keeps the walk); its copies of the search are deleted. `models --json` changed shape with no shim: a host report holds the `Inventory`, `Model.owner` became `names`, `entry-without-file` became `runs-unresolved`, and the walk statistics went. `build.ts` bundles `@zukhruf/model-discovery/walker` as `dist/walker.mjs` beside `dist/probe.mjs`, where `DiskWalk` finds it, and `run-host.ts` sends both to each host. Since agent-plugin 3985c90, `report.ts` spreads `inventory.shape` into its `hostReport` schema and `run-host.ts` reads each host's report with it, so a report of a wrong shape is that host's `host-unreachable` problem, with the path of each fault (#10007). | #8876, #8886 (done)        |
| elt `packages/sdks/macos/speech-models` | Since elt 287e9c34, `SpeechModels` is an inventory of `HuggingFaceCache`, `AppFolders({ home, applications: [] })` and `Spotlight`, filtered by `SpeechModel.of` to whisper.cpp `ggml` files and GGUF files of a transcribing architecture; a title comes from the Handy catalog, else `GgufFile.name`, else the file name, and the Arabic language rule stays. Breaking, with no shim: its options need `clock` and `env`, `list(signal)` gives `{ models, problems }`, `find()` is gone, and a model's id is the source and id of its first name.                                                                                                                                                                                                                                                                                                                                                                                    | #8876, #8887 (done), #8807 |
| context-compiler                        | Its calls of `SpeechModels` move to elt's new API (`clock` and `env`, `list(signal)` and its problems, no `find()`, the new ids) in its own change, on the Mac where its checkout is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | #8876, #8898               |

#8886 and #8887 closed when their copies were deleted (agent-plugin 9dd3e4d, elt 287e9c34); #7593 closed with its app folders as rows of `AppFolders`, proven on the devbox and the Mac mini by Ezz's ruling.

Before and after, elt `speech-models.ts` (287e9c34):

```ts
// Before: three searches of its own
const paths = [
  ...(await this.#cached()), // a glob of the Hugging Face cache
  ...(await this.#kept()), // globs of app folders and ~/Models
  ...(await this.#indexed()), // mdfind
];

// After
const { models, problems } = await new ModelInventory([
  new HuggingFaceCache({ cacheDir: hub }),
  new AppFolders({ home, applications: [] }),
  new Spotlight({ home, clock, env }),
]).list(signal);
return {
  models: models.flatMap((model) => SpeechModel.of(model) ?? []),
  problems,
};
```

## The same concepts in other systems

| Concept                           | Other systems                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A plug-in per source kind         | Prometheus `Discoverer` (`discovery/discovery.go:35`); OpenTelemetry Go `resource.Detector`, merged in order by `resource.Detect` (`sdk/resource/auto.go:18`, `:46`); .NET `Microsoft.Extensions.ServiceDiscovery` endpoint providers ([docs](https://learn.microsoft.com/en-us/dotnet/core/extensions/service-discovery))                                              |
| The merged result of many sources | Ansible inventory: plugins "compile the inventory" from ordered sources ([docs](https://docs.ansible.com/ansible/latest/plugins/inventory.html)); .NET MEF `DirectoryCatalog` "Discovers attributed parts in the assemblies in a specified directory" ([docs](https://learn.microsoft.com/en-us/dotnet/api/system.componentmodel.composition.hosting.directorycatalog)) |
| An owner beats a loose file       | LocalAI: configured models first, then loose files, `LooseFilePolicy` `SKIP_IF_CONFIGURED`                                                                                                                                                                                                                                                                              |
| A store lists its own models      | Ollama: `filepath.Glob` over `manifests/*/*/*/*`, never the blobs; Hugging Face `scan_cache_dir` (`huggingface_hub/utils/_cache_manager.py:871`); LM Studio `lms ls` asks the daemon (`list.ts:310`); Jan: a folder with `model.yml` is a model                                                                                                                         |
| A walk by extension               | GPT4All: `QDirIterator(Subdirectories)` keeps `.gguf` and `.rmodel` (`modellist.cpp:1375-1382`); `gguf-check` `discover_runner_roots`: app roots and environment variables, then a file scan (`gguf_check.py:5261-5370`)                                                                                                                                                |
| Servers only                      | Open WebUI merges `ollama.get_all_models` and `openai.get_all_models` (`models.py:59-82`)                                                                                                                                                                                                                                                                               |
| Stored, served and downloadable   | Foundry Local `Catalog.getModels()` (can download), `getCachedModels()` (on disk), `getLoadedModels()` (served)                                                                                                                                                                                                                                                         |
| A router's models and its files   | llama.cpp router: presets from `--models-dir` (one folder per model, `.gguf` with its `mmproj`) and from the Hugging Face cache                                                                                                                                                                                                                                         |

## Why not an npm package

No Node built-in lists models, the listening sockets of other processes or Spotlight results (a probe of the 67 `builtinModules` of Node v26.14.0). No npm package covers more than one source, and none merges sources (prior-art research, 2026-12-17):

| Package                           | Weekly downloads | What it does                                                           | Why it is not the package                                                                                                                                                                            |
| --------------------------------- | ---------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ollama` 0.6.4                    | 1,010,157        | `list()` = GET `/api/tags`, `ps()` = GET `/api/ps`                     | `ps()` is one GET and `response.json()`, and on an answer that is not a 2xx its `checkOk` writes `console.log` lines, with no option to stop them; the package asks `/api/ps` itself (Departure 22). |
| `@lmstudio/sdk` 2.1.0             | 59,234           | `listDownloadedModels()`, `listLoaded()` through the daemon            | With no server its failure is an uncaught rejection that kills the process ([ADR 0007]); 12 packages.                                                                                                |
| `node-llama-cpp` 3.22.4           | 302,552          | `resolveModelFile` into its own folder, `readGgufFileInfo` of one file | No listing API; 124 packages and native binaries.                                                                                                                                                    |
| `gguf-check` 2.1.0                | 98               | A Python malware scanner in npm; the widest root table                 | No JS API. Its root table is prior art for `AppFolders`.                                                                                                                                             |
| `@nodetool-ai/huggingface` 0.8.30 | 1,996            | `HfFastCache` over the Hugging Face cache                              | One source, tied to `@nodetool-ai/config` and `@nodetool-ai/security`; 55 packages.                                                                                                                  |
| `opencode-local-provider` 0.1.8   | 155              | Probes ports 11434, 1234 and 8080                                      | An OpenCode plugin, not a library; fixed ports only.                                                                                                                                                 |
| `foundry-local-sdk` 2.5.0         | 38,591           | Foundry Local's catalog, cache and loaded models                       | Foundry's own store only.                                                                                                                                                                            |
| `systeminformation` 6.0.2         |                  | `networkConnections()`                                                 | `pid: null` for 51 of 51 listeners on the devbox ([ADR 0008](./docs/adr/0008-listening-servers-are-found-by-the-package-with-its-own-lsof-and-ss-parse.md)).                                         |
| `file-type` 22.3.0                |                  | Magic bytes of many formats                                            | No GGUF ([ADR 0005](./docs/adr/0005-classification-reads-the-bytes-and-stores-never-declare-a-format.md)).                                                                                           |

## API

```ts
import type { z } from 'zod';

import type { Clock } from '@zukhruf/async';
import type { Environment } from '@zukhruf/process';

export interface Discoverer {
  /** Fixed per class: 'hugging-face-cache', 'ollama', 'disk-walk'… */
  readonly name: string;
  /** Rejects with the signal's reason when it aborts. */
  discover(signal: AbortSignal): AsyncIterable<Finding>;
}

export type Finding = Stored | Served | DiscoveryProblem;

/** Ollama's layer media types, mmproj, and the LFM2.5-Audio bundle (glossary, "Role"). */
export type Role = 'model' | 'projector' | 'adapter' | 'tokenizer' | 'vocoder';

export interface Part {
  readonly path: string;
  readonly role: Role;
}

export interface Stored {
  readonly kind: 'stored';
  /** The store, by its own name: 'Hugging Face', 'Ollama', 'Hex', 'disk walk'… */
  readonly source: string;
  /** The id in that store: 'org/repo:Q4_K_M', 'llama3.2:latest'. */
  readonly id: string;
  readonly claim: 'owner' | 'loose';
  readonly parts: readonly [Part, ...Part[]];
}

/** `unreported`: the server's list gives no state, as oMLX's, or one outside the others. */
export type Status =
  'loaded' | 'loading' | 'unloaded' | 'sleeping' | 'failed' | 'unreported';

export type Runs =
  | { readonly kind: 'file'; readonly path: string }
  /** A model folder, as an oMLX id: the model one of whose files lies in it. */
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'stored'; readonly source: string; readonly id: string }
  | { readonly kind: 'unknown' };

export type Served = {
  readonly kind: 'served';
  readonly source: string;
  /** 'http://127.0.0.1:9931' */
  readonly origin: string;
  readonly name: string;
  readonly status: Status;
  readonly runs: Runs;
};

export type DiscoveryProblem =
  | {
      readonly kind: 'folder-blocked';
      readonly discoverer: string;
      readonly path: string;
      /** Since its last progress. */
      readonly seconds: number;
    }
  | {
      readonly kind: 'folder-unreadable';
      readonly discoverer: string;
      readonly path: string;
      readonly code: 'EACCES' | 'EPERM' | 'EDEADLK';
    }
  | {
      /** A file that may be a model refused the `stat` that tells whether it is one. */
      readonly kind: 'file-unreadable';
      readonly discoverer: string;
      readonly path: string;
      readonly code: 'EACCES' | 'EPERM' | 'EDEADLK';
    }
  | {
      /** macOS: EPERM from TCC or SIP, on a folder or a file. */
      readonly kind: 'folder-protected';
      readonly discoverer: string;
      readonly path: string;
      /** The sentence of @zukhruf/tcc FullDiskAccess.remedy. */
      readonly remedy: string;
    }
  | {
      /** `mdutil -s` says that Spotlight does not index the volume of the home folder. */
      readonly kind: 'spotlight-off';
      readonly discoverer: string;
      /** The mount point: '/System/Volumes/Data'. */
      readonly volume: string;
    }
  | {
      readonly kind: 'server-unreachable';
      readonly discoverer: string;
      readonly origin: string;
      /** 'ECONNREFUSED', 'ECONNRESET', 'TimeoutError'… */
      readonly code: string;
    };

export type Endpoint =
  | { readonly kind: 'fixed'; readonly origin: string }
  | { readonly kind: 'listening'; readonly listeners: ProcessListeners };

export type Platform = 'darwin' | 'linux';

export interface Listener {
  readonly program: string;
  /** The local address as the listing prints it, with no zone: `127.0.0.1`, `*`, `0.0.0.0`, `[::1]`, `[::]`. */
  readonly address: string;
  readonly port: number;
  readonly pid: number;
}

export class ProcessListeners {
  constructor(input: {
    readonly platform: Platform;
    readonly clock: Clock;
    readonly env: Environment;
  });
  /** Listeners whose program, in lower case, is in `programs`; a child of another of them is left out. */
  list(programs: ReadonlySet<string>, signal: AbortSignal): Promise<Listener[]>;
}

export class HuggingFaceCache implements Discoverer {
  constructor(input: { readonly cacheDir: string });
}
export class Ollama implements Discoverer {
  constructor(input: {
    readonly modelsDir: string;
    readonly endpoint: Endpoint;
    readonly clock: Clock;
  });
}
export class LmStudio implements Discoverer {
  constructor(input: {
    readonly modelsDir: string;
    readonly endpoint: Endpoint;
    readonly clock: Clock;
  });
}
export class LlamaCppRouter implements Discoverer {
  constructor(input: { readonly endpoint: Endpoint; readonly clock: Clock });
}
export class Omlx implements Discoverer {
  constructor(input: { readonly endpoint: Endpoint; readonly clock: Clock });
}
export class AppFolders implements Discoverer {
  constructor(input: {
    readonly home: string;
    /** Folders that hold `<App>.app` bundles, such as `/Applications`; a model inside a bundle is an owner claim of that app. */
    readonly applications: readonly string[];
  });
}
export class DiskWalk implements Discoverer {
  constructor(input: {
    readonly roots: readonly string[];
    readonly clock: Clock;
    readonly env: Environment;
  });
}
/** macOS only: elsewhere `discover` rejects with the StartError of a missing `mdutil`. */
export class Spotlight implements Discoverer {
  constructor(input: {
    readonly home: string;
    readonly clock: Clock;
    readonly env: Environment;
  });
}

/** Today's roots.ts: the folders people and the programs they install use. */
export function defaultRoots(platform: Platform): Promise<string[]>;

export type Format =
  | 'gguf'
  | 'ggml'
  | 'safetensors'
  | 'onnx'
  | 'pytorch'
  | 'tflite'
  | 'litertlm'
  | 'keras'
  | 'coreml';

export type ModelFileBase = {
  /** As the first name names it: owners first, then by source and id. */
  readonly path: string;
  /** For display; the identity is (dev, ino). */
  readonly realPath: string;
  readonly role: Role;
  /** A Core ML folder: the bytes of everything in it. */
  readonly bytes: number;
};
export type GgufFile = ModelFileBase & {
  readonly format: 'gguf';
  /** general.architecture */
  readonly architecture: string;
  /** From general.file_type: 'Q4_K_M'; absent when the file does not say. */
  readonly quantization?: string;
  /** general.name: 'Parakeet Arabic'; absent when the file does not say. */
  readonly name?: string;
};
export type OtherFile = ModelFileBase & {
  readonly format: Exclude<Format, 'gguf'>;
};
export type ModelFile = GgufFile | OtherFile;

export type Name = {
  readonly source: string;
  readonly id: string;
  readonly claim: 'owner' | 'loose';
};

export type Model = {
  readonly names: readonly [Name, ...Name[]];
  readonly files: readonly [ModelFile, ...ModelFile[]];
  readonly bytes: number;
  /** Each Served whose runs names a file of this model, a folder that holds one, or a name of it. */
  readonly servedBy: readonly Served[];
};

export type InventoryProblem =
  | {
      readonly kind: 'file-unreadable';
      readonly path: string;
      readonly code: 'EACCES' | 'EPERM' | 'EDEADLK';
    }
  | {
      readonly kind: 'gguf-unparsed';
      readonly path: string;
      /**
       * The message of @huggingface/gguf, which gives no code, or the
       * package's own 'general.architecture is missing from the header'.
       */
      readonly message: string;
    }
  | {
      /** Its runs names a file, a folder or a stored name that no model has. */
      readonly kind: 'runs-unresolved';
      readonly served: Served;
    };

/** A `DiscoveryProblem` or an `InventoryProblem`; `file-unreadable` has no `discoverer` when the inventory found it. */
export type Problem =
  | Exclude<DiscoveryProblem, { readonly kind: 'file-unreadable' }>
  | {
      readonly kind: 'file-unreadable';
      readonly discoverer?: string;
      readonly path: string;
      readonly code: 'EACCES' | 'EPERM' | 'EDEADLK';
    }
  | Exclude<InventoryProblem, { readonly kind: 'file-unreadable' }>;

export type Inventory = {
  readonly models: readonly Model[];
  /** Served models whose runs is unknown. */
  readonly unattached: readonly Served[];
  readonly problems: readonly Problem[];
};

/** The zod schema that `Inventory` and the types inside it are inferred from: a `z.ZodObject` with these three keys. */
export const inventory: z.ZodObject<{
  models: z.ZodType<readonly Model[]>;
  unattached: z.ZodType<readonly Served[]>;
  problems: z.ZodType<readonly Problem[]>;
}>;

export class ModelInventory {
  constructor(discoverers: readonly Discoverer[]);
  /** Rejects with the signal's reason, or with the first error a discoverer throws. */
  list(signal: AbortSignal): Promise<Inventory>;
}
```

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-a-discoverer-yields-findings-of-three-kinds-through-one-interface.md): a discoverer yields findings of three kinds through one interface.
- [ADR 0002](./docs/adr/0002-problems-are-findings-not-throws.md): problems are findings, not throws.
- [ADR 0003](./docs/adr/0003-an-owner-claim-beats-a-loose-claim.md): an owner claim beats a loose claim.
- [ADR 0004](./docs/adr/0004-a-file-is-known-by-its-device-and-inode.md): a file is known by its device and inode.
- [ADR 0005](./docs/adr/0005-classification-reads-the-bytes-and-stores-never-declare-a-format.md): classification reads the bytes, and stores never declare a format.
- [ADR 0006](./docs/adr/0006-the-hugging-face-cache-source-scans-as-huggingface-hub-does-until-huggingface-hub-keeps-repos-with-no-refs.md): the Hugging Face cache source scans as huggingface_hub does until @huggingface/hub keeps repos with no refs.
- [ADR 0007](./docs/adr/0007-lm-studio-is-read-through-its-rest-api-not-its-sdk.md): LM Studio is read through its REST API, not its SDK.
- [ADR 0008](./docs/adr/0008-listening-servers-are-found-by-the-package-with-its-own-lsof-and-ss-parse.md): listening servers are found by the package with its own lsof and ss parse.
- [ADR 0009](./docs/adr/0009-the-clock-the-environment-the-folders-and-the-platform-are-inputs-with-no-default.md): the clock, the environment, the folders and the platform are inputs with no default.
- [ADR 0010](./docs/adr/0010-when-two-folders-would-give-two-models-one-name-the-models-add-the-folders-above-them.md): when two folders would give two models one name, the models add the folders above them.
- [ADR 0011](./docs/adr/0011-the-inventory-is-defined-by-one-zod-schema-which-the-package-exports.md): the inventory is defined by one zod schema, which the package exports.

## Layers

```
hosts              agent-plugin models CLI (fleet, SSH, table) · elt SpeechModels (speech filter) · context-compiler
                   ─────────────────────────────── depends on ↓
@zukhruf/model-discovery   discoverers ─ ModelInventory: merge by (dev, ino) · owner beats loose · classify · join served
                   ─────────────────────────────── depends on ↓
base               @zukhruf/async (Clock, ErrGroup) · @zukhruf/fs (containsPath, isErrno, isMissingFileError, isPermissionError) · @zukhruf/process (Command) · @zukhruf/tcc
npm                @huggingface/gguf · zod
```
