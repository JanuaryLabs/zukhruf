# An owner claim beats a loose claim

Amended on 2026-12-24 (#8918) for the names in item 2 of the decision. `Model.names` holds each pair of source and id once: a `Stored` whose source and id the model already has adds no name. Before, a model file that one source reached under one id through several hard links got the same name once for each link. Two owners still keep both names.

Status: Accepted 2026-12-17 by Ezz (backlog #8876).

Decision-makers: the zukhruf session 1b97a075, from LocalAI's rule and the Mac mini walk below. Ezz agreed on 2026-12-17 (#8876, DESIGN AGREED: "an owner Stored beats a scanner Stored").

Two kinds of source see the same file. An **owner** source reads the record of the app that keeps the model: an Ollama manifest, the Hugging Face cache layout, an app's own folder. A **loose** source sees a file and knows nothing of its owner: a disk walk, Spotlight. On the Mac mini on 2026-12-17 the walk split LFM2.5-Audio into 4 models, because a walk groups files by folder and name, while the Hugging Face cache knows that the weights, the `mmproj`, the `tokenizer-` and the `vocoder-` GGUFs are one repo (#8876).

## Decision

- `Stored.claim` is `'owner'` or `'loose'`. A discoverer has one claim for all its findings: `HuggingFaceCache`, `Ollama`, `LmStudio` and `AppFolders` claim `'owner'`; `DiskWalk` and `Spotlight` claim `'loose'`.
- The inventory merges by file identity ([ADR 0004](./0004-a-file-is-known-by-its-device-and-inode.md)):
  1. A loose part whose file is a part of an owner `Stored` leaves its loose `Stored`. A loose `Stored` with no part left is gone.
  2. Two `Stored` whose `model` parts are the same set of files are one `Model`, with each name in `names`. Two owners keep both names: an Ollama blob that a Hugging Face snapshot also links has two owners.
  3. Each other `Stored` is a `Model` of its own.
- The order of the discoverers does not change the result.

## Considered Options

- **The first source wins, in the host's order.** The result then depends on the order of a list, and a host that puts `DiskWalk` first gets the split LFM2.5-Audio.
- **Join by connected parts (any shared file joins two models).** One Hugging Face repo can give one `mmproj` to two quantizations; a join by any part would make them one model.
- **Drop a second owner.** Two apps that keep one file both use it; a host that deletes the file must know both.

## Consequences

- A host that leaves out an owner discoverer sees that owner's files as loose: without `Ollama`, the walk shows the blobs as `sha256-…` models.
- `Model.owner` of today becomes the `names` with `claim: 'owner'`.

## Confirmation

- LocalAI lists configured models first, then loose files; `LooseFilePolicy` `SKIP_IF_CONFIGURED` drops a loose file that a configuration claims (LocalAI's model listing, `LooseFilePolicy` at lines 12-17 and the skip at line 56 of the file the prior-art research read on 2026-12-17).
- Mac mini, 2026-12-17: stores only (the Hugging Face cache) 0.2 s, 6 models; full walk 9.8 s, 24 models, with LFM2.5-Audio split into 4 (#8876).
- Tests in `src/model-inventory.test.ts` (84346ed8), mutation-proved: "a loose file that an owner names through a symbolic link is one model with the owner name only" (and through a hard link), "a loose file beside an owner file stays a loose model", "two owners of one file give one model with both names", "two owners of one file give the same inventory in either order of the discoverers", "a loose model that shares one of its files with an owner keeps only the files no owner names"; in `src/disk-walk.test.ts` (unit 4), through a real walk: "a file that an owner names and the walk finds is one model with the owner name only".
