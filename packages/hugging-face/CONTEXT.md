# Hugging Face datasets

What a Hugging Face dataset repository says about its own files: the card, and which files each split of each config holds. The words are those of the Python libraries `datasets` and `huggingface_hub`, where they have one.

## Language

### The card

**Card**:
The `README.md` of a dataset repository: YAML front matter, then text (`DatasetCard`, `huggingface_hub/repocard.py:420`). A repository with no `README.md` has a card with no config.
_Avoid_: README (the file, which can have no front matter), manifest, metadata

**Config**:
A named table of a dataset: one item of `configs` in the card, with its `config_name` (`MetadataConfigs`, `datasets/utils/metadata.py:46`). Its name is a text with none of `<`, `>`, `:`, `/`, `\`, `|`, `?` and `*`. A folder is never a config.
_Avoid_: subset (the word of the Hub's pages), configuration, table

**Default config**:
The config that `datasets` gives a reader that names none: the only one, the one named `default`, or the one with `default: true` (`datasets/utils/metadata.py:179-189`). A card with several configs can have none, and a card with two is refused. The package does not say which config is the default one.
_Avoid_: main config, first config

**File of the configs**:
The file whose `configs` a card holds (`configsFile` of `DatasetCard`): `.huggingface.yaml` when that file has the key `configs`, or else `README.md`. A line about a problem starts with it.
_Avoid_: origin, source

**Split**:
A named part of the rows of a config, such as `train` or `test`. Its name is words joined by dots, and a word has letters and digits of any script and underscores (`_split_re`, `datasets/naming.py:29`). So `données` and `train.clean` are names, and `held-out`, `my split` and `a..b` are none.
_Avoid_: partition, fold

**Pattern**:
One path or glob that a config declares for a split under `data_files`, relative to the `data_dir` of the config, or to the root when it has none. A glob means what fsspec says it means, and one with a feature that `minimatch` reads in another way is refused. A `data_dir` is no pattern, also when it holds a glob.
_Avoid_: glob (a pattern with no wildcard is a path, and is compared as text), data file (what a pattern matches)

### The files

**Data file**:
A file that a table or text builder of `datasets` reads (`csv`, `json`, `parquet`, `arrow` or `text`). It is known by any suffix of its name, and the case matters: `.csv`, `.tsv`, `.json`, `.jsonl`, `.ndjson`, `.parquet`, `.geoparquet`, `.gpq`, `.arrow` or `.txt`. So `train.csv.gz` is a data file, and `a.PARQUET` is not.
_Avoid_: file (a `LICENSE` is a file and no data file), `data_files` (the key of the card, which holds patterns)

**Search**:
How the files of a config with no `data_files` are found: from the names of folders and files, by the first rule that matches a file, data file or not (`_get_data_files_patterns`, `datasets/data_files.py:259-300`). It then gives data files only.
_Avoid_: inference, fallback, auto-detection

**Claim**:
What a config does to the data files that it is about, also when it is refused. A config with patterns claims each file that one of them matches. A pattern refused as `unsupported-pattern` is not matched, so it claims no file, and the files that it would have matched can be undeclared. A config with no patterns claims every data file below its `data_dir` or the root, and none when it is refused as `unsupported-data-dir`. A pattern that is refused for its `data_dir` claims no file either. The word is of this package.
_Avoid_: hold (a split of a resolved config holds its files), own

**Undeclared file**:
A data file that no config claims, so it is never also in a problem. A hidden file, a file in a hidden or `__` folder and a file with one of the six names that `datasets` ignores, such as `dataset_info.json`, are not counted: `datasets` skips them. An undeclared file is reported and refuses nothing, because the author wrote the card.
_Avoid_: orphan, unplaced file (a data file that the search left out, which refuses its config)

### The answer

**Resolved**:
Said of a config whose every split has its files.
_Avoid_: valid, loaded (no row is read)

**Refused**:
Said of a config with one problem or more, which gives no files. Also said of a card whose text breaks a rule: that is a thrown `RefusedCardError`, since nothing else can be said about the dataset.
_Avoid_: invalid, failed

**Problem**:
One reason that a config is refused, as a value with a `kind`, the names that it is about and a `message`, the reason with no file name. The `configsFile` of the card goes in front of it. The caller decides what to do with it.
_Avoid_: error (that is thrown), warning, issue
