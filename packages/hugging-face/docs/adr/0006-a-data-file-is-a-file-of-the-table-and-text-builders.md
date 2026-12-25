# A data file is a file of the table and text builders

Status: Accepted 2026-12-25 (backlog #10632).

Decision-makers: the zukhruf session of 2026-12-25, which keeps decision 5 of [evals ADR 0024](../../../evals/docs/adr/0024-a-dataset-folder-is-checked-against-its-card-by-the-subpath-that-owns-the-card.md). Ezz approved the API that has it ("Go, as on paper").

The folder of a dataset also holds files that are no data: a `LICENSE`, a picture for the `README.md`, a script. The package must know which files are data, or it cannot say which ones a card leaves out. `datasets` knows it by the extension: `_EXTENSION_TO_MODULE` gives each extension to a builder (`packaged_modules/__init__.py:95-137`), and a file with no known extension is skipped.

## Decision

A data file has one of these suffixes in its name: `.csv`, `.tsv`, `.json`, `.jsonl`, `.ndjson`, `.parquet`, `.geoparquet`, `.gpq`, `.arrow` or `.txt`. They belong to the builders `csv`, `json`, `parquet`, `arrow` and `text` of `datasets`.

1. Any suffix of the name counts, and not only the last, as in `datasets` (`data_files.py:388-393`). So `train.csv.gz` is a data file. The case matters, so `a.PARQUET` is not.
2. Only data files are given, in a split, in `unplaced-files` and in `undeclared`. A pattern that also matches a `LICENSE` skips it.
3. A pattern that matches no data file is `unmatched-pattern`, also when it matches pictures or a `.zip`.
4. The package chooses no format. `datasets` takes the most common extension for the whole repository, and the files of the others are dropped or fail (`load.py:219-247`). Here a split gives all its data files, and the reader of the caller refuses what it cannot read.

## Considered Options

- **Every extension of `datasets`.** `.md` is the card itself, and `.toml` is a config of a code project. The builders for media and archives add rules that are more than "the files of a split": labels from the names of folders, and a `metadata.csv` beside the pictures. They come later, with those rules.
- **The files of `conll`, `xml`, `hdf5`, `lance`, `tsfile` and `vortex` too.** `datasets` reads them, and no consumer of this package does. They come when one does.
- **Every file is a data file.** Each `LICENSE` would be undeclared.
- **The caller gives the extensions.** Two callers would then get two answers for one dataset. The list is a fact of the format, not of the caller.
- **One format for each repository, as `datasets` does.** With one Parquet file and two CSV files, `datasets` drops the Parquet file with no message.

## Consequences

- A dataset of pictures or sounds is refused with `unmatched-pattern` or `no-data-files`, until its builders come.
- A split can hold files of two formats. A reader that wants one format checks it, as `HfDatasetLayout` does.
- A glob that matches a data file and also a `.md`, a picture or a `.zip` gives the data file only, and nothing names the other. `datasets` gives both.
- `.zip` stays out until the archive builders come.

## Confirmation

The list of suffixes is written, in [`data-file.ts`](../../src/data-file.ts). [`dataset-files.test.ts`](../../src/dataset-files.test.ts) runs each of the 138 recorded folders, and a test of its own holds the ten suffixes. The mutation run of 2026-12-25 made 193 breaks of the source. The tests caught 164 of them, and all 193 after sixteen more recorded folders and four more tests. The table of extensions was read in `datasets` 5.2.0. Recorded on 2026-12-25, in [`datasets-5.2.0.json`](../../src/testing/datasets-5.2.0.json):

- `two-csv-files-beside-a-parquet-file`: with no card, `datasets` gives the two CSV files only.
- `compressed-csv`: `a.csv.gz` is given. `extension-in-capitals`: `a.PARQUET` is not found.
- `markdown-is-no-data-file`: `datasets` gives `NOTES.md` beside `a.parquet`. `picture-is-no-data-file`: it gives `a.png`.

Probed on the same day: a glob over `a.png` and `b.parquet`, and one over `a.zip` and `b.csv`, give both files.

evals had the same ten extensions until its card moved here.
