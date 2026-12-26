# Model discovery

> The glossary of `@zukhruf/model-discovery` (#8876): every unit of the paper of 2026-12-17 is built.

Find the local AI models of one machine: the files that stores keep, the models that servers have loaded, and how they join. The words are the leaders' where they have one: Prometheus "discovery" and "discoverer", Ansible "inventory", LocalAI "loose files", Ollama's layer media types, llama.cpp's router status. The words below have one meaning each in the documents of this package.

## Language

### The sources

**Discoverer**:
One kind of source of models, as a class: `HuggingFaceCache`, `Ollama`, `LmStudio`, `LlamaCppRouter`, `Omlx`, `AppFolders`, `DiskWalk`, `Spotlight`. Its `discover(signal)` yields findings. Prometheus `Discoverer` (`discovery/discovery.go:35`); OpenTelemetry `resource.Detector`.
_Avoid_: Provider, scanner (only some discoverers scan), plugin, detector (OTel's detector describes its own process)

**Source**:
The app, store or index that a stored or served finding comes from, by its own name: `Hugging Face`, `Ollama`, `LM Studio`, `llama.cpp`, `Hex`, `Handy`, `disk walk`, `Spotlight`. One discoverer can report many sources: `AppFolders` reports one for each app of its table.
_Avoid_: Owner (an owner is a source with an owner claim), origin (the URL of a server)

**Owner claim**:
The claim of a source that reads the app's own record of its models: a manifest, the cache layout, the app's folder. LocalAI calls these "configured" models. "Owner claim" is a word of this package.
_Avoid_: Authority, configured

**Loose claim**:
The claim of a source that sees a file and knows nothing of its owner: a disk walk, Spotlight. LocalAI's "loose files" (`LooseFilePolicy`).
_Avoid_: Scanner claim (the name in #8876 before this paper), orphan, unowned

### The findings

**Finding**:
One item that a discoverer yields: a stored model, a served model or a discovery problem. A word of this package.
_Avoid_: Result, event, target (Prometheus's word for what it discovers)

**Stored**:
A model on disk as one source groups it: a source, an id in that source, a claim and its parts. LM Studio says "downloaded", Foundry Local and Hugging Face say "cached".
_Avoid_: Installed, downloaded, cached (each is one app's word)

**Part**:
One file or one Core ML folder of a stored model, with its role.
_Avoid_: Layer (Ollama's word, which also covers templates and licenses), blob, shard (a shard is one kind of `model` part)

**Role**:
What a part is for. `model`, `projector` and `adapter` are Ollama's layer media types `application/vnd.ollama.image.model`, `.projector` and `.adapter`; a Hugging Face `mmproj-*` GGUF is a `projector`, as the llama.cpp router pairs it. `tokenizer` and `vocoder` are the `tokenizer-` and `vocoder-` GGUFs of the LFM2.5-Audio bundle (the Mac mini walk of 2026-12-17). Each shard, each ONNX external-data file and each graph of a transducer (its encoder, decoder and joiner) is a `model` part.
_Avoid_: Kind, type

**Served**:
A model that a server lists: its source, the server's origin, the model's name, its status and what it runs. The word is this package's; the leaders say "loaded" for one status of it.
_Avoid_: Running, loaded (a status), deployed

**Status**:
The state of a served model, in the words of the llama.cpp router's `/v1/models` `status.value`: `loaded`, `loading`, `unloaded`, `sleeping`, and `failed` when `status.failed` is true; and `unreported` when the server's list gives no state, as oMLX's, or a value outside these.
_Avoid_: State, health

**Runs**:
What a served model runs: a file (`kind: 'file'`, from the router's `--model` argument or preset), a model folder (`kind: 'folder'`, an oMLX id that is a path: the model one of whose files lies in it), a stored model of a source (`kind: 'stored'`, Ollama's and LM Studio's names), or nothing that the server says (`kind: 'unknown'`).
_Avoid_: Model path, backing file

**Discovery problem**:
A fact of the machine that stopped part of a discoverer, as data: `folder-blocked`, `folder-unreadable`, `file-unreadable`, `folder-protected`, `spotlight-off`, `server-unreachable`.
_Avoid_: Error (an error is thrown), warning

**Protected folder**:
A folder that macOS refuses with `EPERM`: TCC (Transparency, Consent, and Control) or SIP keeps it. Its problem carries the remedy of `@zukhruf/tcc`.
_Avoid_: Private folder, denied folder

### The inventory

**Inventory**:
What `ModelInventory.list` gives: the models, the served models that run nothing the server names, and the problems. Ansible's word for the result of many ordered sources. It is plain JSON, and the schema `inventory` reads it in another process.
_Avoid_: Catalog (Foundry Local's word for what can be downloaded), registry (MLflow's word for explicit registration), report

**Model**:
One set of files that one or more stored findings name, with every name and every served model that runs it.
_Avoid_: Entry, item

**Name**:
One stored finding's name for a model: its source, its id and its claim. A model has one name for each distinct pair of source and id, so one source can give it several names.
_Avoid_: Alias, label

**File identity**:
The pair `(dev, ino)` of a bigint stat. Two paths with one identity are one file.
_Avoid_: Real path (kept for display only), inode (half of the pair)

**Classification**:
What the inventory reads from a file's bytes: its format, and for GGUF its architecture, quantization and name (`general.name`).
_Avoid_: Detection, sniff (the first step only), type

**Unattached**:
A served model whose runs is `unknown`. It lives in `Inventory.unattached` and nowhere else.
_Avoid_: Orphan, unlinked

**Listener**:
A process that listens on a TCP port of this machine, with its program name, local address, port and pid. `ProcessListeners` lists them; a `listening` endpoint builds a server's origin from the address (a wildcard at loopback).
_Avoid_: Socket, server (a server is a listener that serves models)
