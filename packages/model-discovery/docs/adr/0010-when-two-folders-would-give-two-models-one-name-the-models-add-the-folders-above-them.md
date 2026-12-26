# When two folders would give two models one name, the models add the folders above them

Status: Accepted 2026-12-25 by Ezz (backlog #10781).

Decision-makers: the sessions of the debt and defect sweep of 2026-12-25 (the one that built the rule and the one that reviewed it), from the layouts and the measurement below. Ezz accepted it: asked "may two same-named model folders get their parent folders in their ids (new ADR 0010)?", he chose "Go".

`DiskWalk`, `Spotlight` and `AppFolders` name a model after its folder when the folder has `config.json`, holds one set of shards, or holds a transducer. Such a folder often has a name that says nothing. icefall writes a training to `<recipe>/exp`, and a diffusers pipeline has a folder `unet`. So two models had one id, and a host could not tell them apart.

## Decision

When two folders would give two models one name, the models of each folder add the folders above it until the names differ: `a/zipformer/exp` and `b/zipformer/exp`.

- A name that no other folder has stays as it is. One `<model>/exp` alone is `exp`.
- The rule holds among the folders that one `DiskWalk`, one `Spotlight` or one folder of `AppFolders` reads.
- Two folders clash only when their models are different files. The files are compared by `(dev, ino)` ([ADR 0004](./0004-a-file-is-known-by-its-device-and-inode.md)). A model that hard links, links or a second mount show in several folders of one name keeps one name. When another model has that name, it is named after the first of its folders.
- **The id of such a model is not stable.** It changes when a folder of the same name, with other files in it, comes or goes. A host that stores an id must be ready to find nothing under it.

## Considered Options

- **A list of folder names that say nothing** (`exp`, `checkpoints`). It misses each name that is not in the list. It also makes a new clash: a model in `a` and one in `a/exp` would both be `a`.
- **Always `<parent>/<folder>`.** The id would not depend on a folder of the same name one level up. But it changes the id of each model with such a name, and two `zipformer/exp` still clash.
- **Always name `<model>/exp` after `<model>`.** The disk does not say which folder is the model. The parent of `exp` is often the recipe, such as `zipformer`.
- **Compare the real paths of the folders.** Hard links and a second mount have several real paths, so one model got two names.

## Consequences

- A stored id that finds nothing is better than the state before: then the id stood for two models, and a host could take the wrong one with no sign of it.
- A folder counts also when the inventory lists no model of it: its files are no model, or an app owns them. A source does not know that when it gives the names. So a hard-linked copy of a model still gets two names when one of its two folders also holds a large file that is no model: with `extra.bin` in `b/voice` only, the one model is listed as `a/voice` and `b/voice`.
- A model that has the name of its files, such as `model.onnx` in two folders, is not in this rule. Two such models still have one id.

## Confirmation

- icefall: `--exp-dir` is `zipformer/exp` by default (`egs/librispeech/ASR/zipformer/train.py:374-376`). Of 29 icefall repositories with the ONNX files of a transducer on Hugging Face (the first 200 search hits, 2026-12-25), 23 keep them only in `exp/`.
- One walk of a home folder on the devbox (2026-12-25), named with the code before and after: 0 of 13,255 ids change. Only 6 of these models have the name of their folder.
- Tests: the table "app folders" in `src/stored.test.ts`, and "a model that a walk reaches in two folders has one name" in `src/disk-walk.test.ts`, with hard links and with links. A comparison by path fails the second.
