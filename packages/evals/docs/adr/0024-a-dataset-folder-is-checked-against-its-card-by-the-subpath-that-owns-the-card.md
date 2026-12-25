# A dataset folder is checked against its card by the subpath that owns the card

Superseded on 2026-12-25 (#10632) by [hugging-face ADR 0001](../../../hugging-face/docs/adr/0001-the-dataset-card-and-its-data-files-are-a-package-since-elt-needs-them-without-evals.md) and by the amendment of that day in [nx ADR 0037](../../../nx/docs/adr/0037-a-dataset-project-gets-a-dataset-target-that-checks-its-folder-against-its-card.md). `validateDataset` and `DatasetProblem` are deleted, and the check is split by owner. `DatasetRepository` of `@zukhruf/hugging-face` gives the files of each config, the `problems` of each refused config and the `undeclared` data files, by the rules of datasets. The rule that a dataset must have a card that declares every data file (#9426), and the entries of a project that are no data (decision 6), live in the dataset check of `@zukhruf/nx`.

Status: Accepted 2026-12-19 (zukhruf #9426 step 1c).

Amended 2026-12-25 (#10865): a refusal of what a file holds is a `RefusedDataError`; the checks of an argument keep their class. A path of a split with an empty, `.` or `..` part is a `refused-card` problem, and the check goes on with the other paths (decision 4).

Decision-makers: Ezz (2026-12-19: every dataset in his repos is a Hugging Face dataset from day zero, enforced by a check; "A: split by owner", which puts the check of a dataset folder in `@zukhruf/evals`, the tag rule in `@zukhruf/eslint` and the task in `@zukhruf/nx`); the implementer session of #9426 step 1c, on the API, the data extensions, the entries that are no data and the `unmatched-path` problem.

## Context

The rule of #9426 is that a project tagged `type:dataset` is a Hugging Face dataset: a `README.md` card whose `configs` name the data files of each split, and no data file outside them. The first design checked the card in an `@zukhruf/eslint` rule. [eslint ADR 0003](../../../eslint/docs/adr/0003-the-workspace-lints-with-source.md) stops it: zukhruf lints with eslint's source imported by path, Nx loads that config before any build, so a rule can import no workspace package by name, and a rule that called `DatasetCard` broke every nx command in a fresh clone. The card's knowledge lives in `./hugging-face` ([ADR 0021](./0021-a-hugging-face-dataset-card-is-a-subpath-that-ranking-imports.md)); copying it into eslint would give it a second home.

| Leader                                    | What                                                                                                                                                                                                                                                    | Source                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| huggingface_hub `RepoCard.validate`       | Sends the card's text to the Hub's `/api/validate-yaml` and raises a `ValueError` with the Hub's text on a 400. The check is the card's own method, and the Hub, not the client, owns the rules; it reads no data file.                                 | `huggingface_hub/repocard.py:189-224`                                  |
| datasets `resolve_pattern`                | Resolves each path of `data_files` with fsspec's glob against the repository root, keeps files only, ignores hidden entries and `__` folders unless the pattern names them, and raises `FileNotFoundError` when a pattern matches no file.              | datasets 5.2.0 `data_files.py:303-408`                                 |
| datasets `_EXTENSION_TO_MODULE`           | The extensions each packaged builder reads: `csv` (`.csv`, `.tsv`), `json` (`.json`, `.jsonl`, `.ndjson`), `parquet` (`.parquet`, `.geoparquet`, `.gpq`), `arrow`, `text` (`.txt`), and builders for media, biology, `.tar`, `.md`, `.toml` and others. | datasets 5.2.0 `packaged_modules/__init__.py:95-137`                   |
| `DatasetCard` and `glob` of `@zukhruf/fs` | `dataFiles(config)` gives each split's paths as datasets' `sanitize_patterns` does; `HfDatasetLayout` resolves each with `glob`, which keeps a dot name out unless the pattern names it.                                                                | `src/hugging-face/dataset-card.ts`, `src/ranking/hf-dataset-layout.ts` |

## Decision

1. **`validateDataset(fileSystem)` of `./hugging-face` gives the problems of a folder**, as a list of the union `DatasetProblem`: `missing-card`, `refused-card` (with `DatasetCard`'s `SyntaxError`, `TypeError` or `RangeError`), `unmatched-path` (with its config, split and path) and `undeclared-file` (with its path). It prints nothing and exits nothing; the task of `@zukhruf/nx` that runs it on each `type:dataset` project (#9426 step 1d) decides what to do with them. It is a function beside `DatasetCard`, not a method as `RepoCard.validate` is, since it reads the folder, and a missing card has no card to call it on.
2. **The folder is a `FileSystem`**, read through `readFile`, `readDir` and `glob` of `@zukhruf/fs`, never through the process's working directory. The card is read by trying to open it (`FileNotFoundError` is `missing-card`), not by asking first.
3. **A refused card stops the check.** With no card that parses, no file is declared, so the list of undeclared files would name every data file and hide the one cause.
4. **Each path of each split resolves with `glob`**, the resolution `HfDatasetLayout` uses; a path that matches no file is `unmatched-path`, as `resolve_pattern` raises `FileNotFoundError`. The brief asked for missing cards, refusals and undeclared files; an unmatched path is added because `load_dataset` fails on it as surely as on a missing card.
5. **A data file has the extension of a table or text builder of datasets**: `.csv`, `.tsv`, `.json`, `.jsonl`, `.ndjson`, `.parquet`, `.geoparquet`, `.gpq`, `.arrow` and `.txt`. The other builders' extensions are left out: `.md` and `.toml` (harbor) are the card and the configs of a code project, and media, biology and archive formats are not what a dataset project of these repos holds.
6. **A dataset project also holds code, so these entries are no data**: hidden entries and `__` folders, as `resolve_pattern` ignores them; every `node_modules`; and at the folder's root `src`, `dist`, `package.json`, `project.json` and `tsconfig*.json`, the code, build output and manifests of an Nx project. The folder's files are what the `FileSystem` holds, committed or not: reading the committed files would need git, and a data file that git ignores is still a file that `load_dataset` reads from the folder.

## Considered Options

- **The check in an `@zukhruf/eslint` rule.** eslint ADR 0003 forbids the import, and a copy of the card logic in eslint would give the card's knowledge a second home.
- **A method of `DatasetCard`, as `RepoCard.validate`.** The card is text; the check reads a folder, and its first problem is the absence of a card.
- **Strings as problems.** A task, an agent and a test read a `kind` and its fields; a sentence they would have to parse.
- **Every extension of `_EXTENSION_TO_MODULE`.** `.md` is the card itself, and a project's notes or configs would count as data.
- **Committed files only, through git.** A second input beside the `FileSystem`, and a file git ignores is still read by `load_dataset` from a local folder.

## Consequences

- `./hugging-face` now imports `@zukhruf/fs` (`readFile`, `readDir`, `glob`), a dependency the package already has; it still imports no other subpath.
- A dataset whose card declares a config with no `data_files` is refused, as `DatasetCard.dataFiles` refuses it: the check does not port datasets' own search of the repository (`get_data_patterns`).
- A folder outside a project, such as a downloaded Hub dataset, has no `src` or `package.json`, so the root exclusions remove nothing from it.

## Confirmation

`src/hugging-face/validate-dataset.test.ts`, each over a real `DirFileSystem` of a temporary folder: a card that names every data file through a glob and a path gives no problem; no `README.md` gives `missing-card`; a card with no front matter and a config with no `data_files` give `refused-card` with `DatasetCard`'s error; one undeclared file is reported, and only it; a path of a split that matches no file is reported with its config and split; and `src/`, `dist/`, `package.json`, `project.json`, `tsconfig*.json`, `node_modules/`, `.nx/` and `__pycache__/` are no data.
