# The dataset card and its data files are a package, since elt needs them without evals

Amended on 2026-12-27 (#11270): `HfDatasetLayout` left `@zukhruf/evals` and is `MtebLayout` of [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme) ([evals ranking ADR 0030](../../../evals/docs/adr/ranking/0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)). So evals does not use this package at all, and where the text below names evals as a user of the card, read `@capricious/collections`. The decision and its reason hold: elt and `@zukhruf/nx` use the card without the scorer and without the collection.

Confirmed on 2026-12-26 (#11294): the package stays. Ezz asked "why we have hugging face package to start with? we already have cli and client library from them". No package of huggingface.js (21 read), no command of `hf` 2.7.0 and no Hub API gives the files of each split for a local folder or a pinned commit. Python `datasets` does, and this record did not name that option, so it is now the last one under Considered Options. Ezz chose "Keep the package (Recommended)" over it. He also chose "Keep (Recommended)" for four rules that none of 110 public datasets and no repository of his reaches: `.huggingface.yaml`, `data_dir`, the refused glob features and the table of YAML scalars. The 110 are those of the 160 most downloaded datasets whose `README.md` could be read with no token.

Status: Accepted 2026-12-25 (backlog #10632).

Decision-makers: Ezz, on 2026-12-25, who approved the API ("Go, as on paper") and left the npm name to the session ("go with your pick"). Ezz, on 2026-12-26, who kept the package over Python `datasets` ("Keep the package (Recommended)") and kept the four rules that no sampled dataset reaches ("Keep (Recommended)"). The zukhruf session of that day, on the name, the home and the rest, from the count and the survey below.

Until this decision, `@zukhruf/evals` held the only reader of a Hugging Face dataset card, as its subpath `./hugging-face`. [evals ADR 0021](../../../evals/docs/adr/0021-a-hugging-face-dataset-card-is-a-subpath-that-ranking-imports.md) considered a package and wrote down when it would come:

> **A new package, such as `@zukhruf/hf-datasets`.** One more package for one class whose only writer today is `HfDatasetLayout`; a subpath keeps the layout and the card in one release. The card moves out when a consumer outside evals needs it without evals.

That consumer is here: `@eltjs/sdk-hugging-face-dataset` of elt reads a downloaded dataset and scores nothing. With the subpath it would install three Parquet packages and five Markdown and scoring peers that it never calls.

The resolver, which turns the paths of a split into files, was also in more than one place. `validateDataset` and `HfDatasetLayout` of evals each had one, mteb opens each path as a name, and elt needs it too. That is past the third place of the Rule of Three.

## Decision

`@zukhruf/hugging-face`, in `packages/hugging-face`, holds the dataset card and the resolver of its data files.

1. It is a base package with the tags `std:base` and `layer:island`. It depends on `yaml`, `minimatch`, `@zukhruf/errors` and `@zukhruf/fs`.
2. The name is the name of the platform, as `docker`, `python`, `launchd` and `systemd` are. The classes carry the word `Dataset`, as in `from huggingface_hub import DatasetCard`.
3. The card leaves evals whole. `@zukhruf/evals/hugging-face` goes with no re-export, and each consumer moves in the commit that moves the card or in its own item.
4. The package reports `problems` and `undeclared`, and holds no rule about them. "A dataset must have a card that declares every data file" (#9426) lives in the dataset check of `@zukhruf/nx`, which also knows which entries of an Nx project are code, and in the release check of capricious.
5. `HfDatasetLayout` rejects with a `RefusedDataError` when a card names a file that is not in the folder. One rule holds for a path and for a glob.

## Considered Options

- **Stay in evals.** elt would install what it does not use, against the exit clause above.
- **`@zukhruf/fs/hugging-face`.** [fs ADR 0018](../../../fs/docs/adr/0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md) removed that subpath.
- **capricious or elt.** `@zukhruf/nx` and evals would depend on a consumer, and zukhruf never depends on capricious (#9406).
- **The name `@zukhruf/hugging-face-datasets`.** It cannot hold what may come later and also serves models: the `hf` download (#9363), the card metadata (#9389) and the cache layout. That would be a second package and a second name.
- **The name `@zukhruf/datasets`.** It reads as any dataset. `@capricious/datasets` is a dataset builder, and Python's `datasets` also loads rows.
- **The name `@zukhruf/hf-datasets`**, the example of ADR 0021. zukhruf writes `hugging-face` everywhere else, and it is as narrow as the first.
- **A strict check in this package**, as `validateDataset` is. The names of Nx folders and a rule of one owner would sit in a package that strangers install.
- **`FileNotFoundError` kept for a named file that is not there.** One rule for globs and another for names would stay.
- **Spawn Python `datasets`** (weighed on 2026-12-26, #11294). Each user of the npm package would need Python. The environment of `datasets` 5.2.0 takes 318 MB on disk, its compressed Linux wheels are 92 MB, and one warm call takes 0.55 s. Its answers are almost the same: of 45 configs of 21 public datasets, 42 have the same files in the same order, 1 is refused by both, and 2 differ by documented choices of this package. In Open-Sora-Plan the videos are no data files here ([ADR 0006](./0006-a-data-file-is-a-file-of-the-table-and-text-builders.md)), and in TinyStories Python drops a file that this package reports.

## Consequences

- Decisions 1 and 2 of evals ADR 0021, and evals ADR 0024, are superseded.
- `@zukhruf/nx` drops its dependency on `@zukhruf/evals`, whose only use there is the dataset check and generator.
- The package is public, because the public evals and nx depend on it and elt installs it from npm. It was `"private": true` until the move.
- capricious no longer gets a `FileNotFoundError` from `HfDatasetLayout.read`, so its `collection-loader.ts:95` no longer says which file is missing.
- The layout of the Hub cache stays out. `@zukhruf/model-discovery` and elt share three facts of it and differ in the rest. That is two places, and a third decides its home.

## Confirmation

The move of 2026-12-25 confirms it: `HfDatasetLayout` ([`hf-dataset-layout.test.ts`](https://github.com/JanuaryLabs/zukhruf/blob/5164a5ca59ad6e66411c7d1b2dbfdf49ecc2931f/packages/evals/src/ranking/hf-dataset-layout.test.ts)) and the dataset check of `@zukhruf/nx` ([`check.test.ts`](../../../nx/src/dataset/scripts/check.test.ts)) run on this package, and `@zukhruf/evals` has no card. What was read on 2026-12-25:

- A search for `config_name` and `data_files` over the TypeScript and Python of the owner's repositories found no other implementation.
- The vendor has two libraries: `huggingface_hub` owns the text of the card (`repocard.py:37`, `:420`), and `datasets` owns the configs and the data files (`utils/metadata.py:46-189`, `data_files.py:303-406`). This package takes the card of the first and the data files of the second.
- `@huggingface/hub` 2.19.0 has the type of a parsed card, and no YAML parser, front matter reader or pattern resolver. The [README](../../README.md) lists the other packages.
- The move follows `d0b882f97`, in which `@zukhruf/json` left `@zukhruf/docker` with its first consumer in one commit.
