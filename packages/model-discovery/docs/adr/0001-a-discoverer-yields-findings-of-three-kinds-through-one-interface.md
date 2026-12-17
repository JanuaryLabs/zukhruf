# A discoverer yields findings of three kinds through one interface

Status: Accepted 2026-12-17 by Ezz (backlog #8876).

Decision-makers: Ezz, on 2026-12-17 (#8876, DESIGN AGREED): one list of sources with one interface; he rejected two lists (stores and servers), because Ollama and LM Studio are both a store and a server. The zukhruf session 1b97a075 chose the pattern and the names from the leaders below.

Two places search this machine for local models today (#8876, LEDGER): agent-plugin `apps/personal/cli/models` (a disk walk, magic bytes, four layouts, an owner table, the listening model servers) and elt `SpeechModels` (`speech-models.ts:29`: the Hugging Face cache, app folders, `~/Models` and Spotlight). Each source of models has its own way to list them. Ollama reads its manifests, the Hugging Face cache has its own folder layout, LM Studio and llama.cpp answer over HTTP, a disk walk and Spotlight see files with no owner. Some sources are only a store (the Hugging Face cache), one is only a server (the llama.cpp router), and two are both (Ollama, LM Studio).

## Decision

- A **discoverer** is one source kind: `interface Discoverer { readonly name: string; discover(signal: AbortSignal): AsyncIterable<Finding> }`.
- A **finding** is `Stored | Served | DiscoveryProblem`, by `kind`. A discoverer that is a store and a server yields both kinds from one `discover` call.
- The host builds the list of discoverers at its composition root and gives it to `new ModelInventory(discoverers)`. The package keeps no registry of discoverers.
- The package is `@zukhruf/model-discovery`, in the base layer (`std:base`, root [ADR 0001](../../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md)): it imports `@zukhruf/async`, `@zukhruf/fs`, `@zukhruf/process`, `@zukhruf/tcc` and npm packages only.

## Considered Options

- **Two lists: stores and servers.** Ezz rejected it on 2026-12-17: Ollama and LM Studio would each be two objects with one configuration, and a host could give one half.
- **A global registry of discoverer kinds, chosen by name in a configuration file** (Prometheus `discovery.RegisterConfig`). The registry exists so that a YAML file can name providers. No host here reads discoverers from a file, so the registry has no reason.
- **One function per source and no common type.** Each host would merge the results itself. The merge (owner beats loose, one file identity, servers joined to files) is the knowledge that both copies hold today.
- **A callback per finding** (`discover(emit)`). An async iterable stops when its consumer stops (`return()` on `break`), and it carries back-pressure. A callback does neither.

## Consequences

- A new source is a new class. No other code changes.
- A discoverer that throws ends its iterable. Thus a failure that the next step handles is a finding, not a throw ([ADR 0002](./0002-problems-are-findings-not-throws.md)).
- The name "discovery" and "discoverer" follow Prometheus; "inventory" follows Ansible. "Finding" is a word that this package makes; no leader has a word for "one item of any kind that a source reports".

## Confirmation

- Prometheus: each provider implements `Discoverer` and sends target groups on a channel (`discovery/discovery.go:35`).
- OpenTelemetry Go: `resource.Detector.Detect(ctx)`, and `resource.Detect(ctx, detectors...)` merges the detectors in order (`sdk/resource/auto.go:18`, `:46`).
- .NET `Microsoft.Extensions.ServiceDiscovery`: endpoint providers resolve one logical name ([learn.microsoft.com](https://learn.microsoft.com/en-us/dotnet/core/extensions/service-discovery)).
- Ansible: inventory plugins "compile the inventory" from many ordered sources ([inventory plugins](https://docs.ansible.com/ansible/latest/plugins/inventory.html)).
- Tests to write: an inventory of one fake discoverer that yields one stored, one served and one problem lists all three; a `break` after the first finding of a discoverer calls its `return()`.
