# The search of a config with no data_files refuses what it would leave out

Status: Accepted 2026-12-25 (backlog #10632).

Decision-makers: the zukhruf session of 2026-12-25, from the rules of `datasets` and its probes. Ezz approved the API that has it ("Go, as on paper").

A config can declare no `data_files`, and a dataset can have no card. `datasets` then searches for the files by their names (`_get_data_files_patterns`, `data_files.py:259-300`). It tries its rules in order, and the first rule that matches a file wins for the whole folder. What that rule does not match is not read, and nothing says so. With `train/x.parquet` and `test.parquet`, the rule for folders wins, and the test file is gone.

The card that `@zukhruf/evals` had until 2026-12-25 refused a config with no `data_files`, because it did not have the search.

## Decision

The package has the search of `datasets`, and refuses the config when the winning rule leaves a data file out.

1. The search runs below the `data_dir` of the config, or below the root. It looks at every file, as `datasets` does (`data_files.py:493`), so a file that is no data file can win. The first rule that matches wins:
   1. `data/<split>-NNNNN-of-NNNNN*.*`, where the split can have any name. A name with a dash is `refused-split-name`.
   2. A `.eval` file, for the `eval` builder.
   3. `task.toml` or `instruction.md`, for the `harbor` builder.
   4. A folder that is named by a split keyword.
   5. A file that is named by a split keyword.
   6. Every file is `train`.
2. The winning rule then gives data files only. A file that two of its patterns match comes twice, as in `datasets`.
3. A data file below that folder that the winning rule does not match gives `unplaced-files`, with the names of the files in byte order. This holds also when the winner places no data file at all, such as `eval.yaml` beside `a.parquet`.
4. When rule 2 or 3 wins, its files give `unsupported-files` (`data_files.py:97-98`, `:101-107`). The data files beside them give `unplaced-files`, so that config has both problems.
5. No data file and no file of those two builders gives `no-data-files`.
6. A card with no config is searched as one config, `default`. A folder never becomes a config.
7. `data_files` with no value is as absent, so the search runs. `datasets` does so in every config but the first, where it fails.

## Considered Options

- **Drop the files with no message, as `datasets` does.** The caller would load a part of a dataset and take it for the whole.
- **Report them as `undeclared` and resolve the config.** Undeclared files are left out by the author, who wrote the card. Here a guess left them out.
- **No search, as evals had it.** Each dataset with no `configs` would be refused, and `datasets` loads them.
- **Look at data files only when the winner is picked.** `eval.yaml` beside `a.parquet` would resolve to `train`, where `datasets` fails. But a `test/` folder that holds only a picture would lose here and win in `datasets` (probed: `test/p.png` beside `a.parquet` gives the picture only), so the package would give another answer with no error.
- **Folders as configs.** `en/` and `fr/` look like two tables, but `datasets` joins them into one (`load.py:465-472`).

## Consequences

- Some datasets that `datasets` loads in part are refused here. The way out is to add `configs` to the card.
- The keywords are case-sensitive, so `TRAIN.parquet` is found by the last rule only, as in `datasets`.
- One file can be in two splits, such as `train_test.parquet`, as in `datasets`.
- How many public datasets have no `configs` was not measured.

## Confirmation

The search is written, in [`data-files-search.ts`](../../src/data-files-search.ts). [`dataset-files.test.ts`](../../src/dataset-files.test.ts) runs each of the 138 recorded folders, the cases below among them. The mutation run of 2026-12-25 made 193 breaks of the source. The tests caught 164 of them, and all 193 after sixteen more recorded folders and four more tests. Recorded on 2026-12-25 from `datasets` 5.2.0, one folder for each case, in [`datasets-5.2.0.json`](../../src/testing/datasets-5.2.0.json):

- `search-shards-beside-another-file`: sharded files of the splits `train` and `prompt` in `data/`, and `extra.parquet` beside the folder. The extra file is absent from the answer.
- `search-split-folder-beside-a-split-file`: `train/a.parquet` and `test.parquet`. Only `train` is given.
- `search-split-files-beside-another-file`: `train.parquet`, `my_test_1.parquet` and `other.parquet`. The last is absent.
- `search-split-folders-beside-another-folder`: `c1/train`, `c1/prompt` and `c2/train`. The two `train` folders are joined, and `prompt` is absent.
- `search-split-name-on-a-file-that-is-no-data`: `eval.yaml` and `a.parquet`. The first wins, and `datasets` finds no data file.
- `search-eval-log-beside-a-parquet-file`: `run.eval` and `a.parquet`. Only the log is given.
- `search-split-folder-in-a-split-folder`: `test/test-1/a.parquet` is given twice.
- `data-files-of-no-value` and `data-files-of-no-value-in-a-later-config`: an error, and the search.

In this package each of the first six is a refused config with `unplaced-files`. The one with `run.eval` also has `unsupported-files`.
