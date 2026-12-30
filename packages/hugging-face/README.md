# @zukhruf/hugging-face

Read the card of a Hugging Face dataset, and find which files each split of each config holds.

A Hugging Face dataset is a folder of data files with a `README.md`. The YAML at the top of that file, the card, says which files belong to which table (a config) and to which part of it (a split). When the card does not say it, the Python library `datasets` finds the files by their names. This package gives the same answer in TypeScript, by the rules of `datasets` 5.2.0. It takes a list of paths or a folder, so it needs no download, no network and no Python.

**The invariant.** Where `datasets` gives files, the package gives the same files or refuses by name. Where `datasets` fails, the package may give the answer that its rules imply. There are two exceptions ([ADR 0006](./docs/adr/0006-a-data-file-is-a-file-of-the-table-and-text-builders.md)):

1. **The format choice.** `datasets` keeps only the files of the builder it infers. The package gives every data file, since each reader knows its formats.
2. **A file that is no data file here**, such as `NOTES.md`, `a.png` or `a.zip`. A glob that also matches a data file passes over it and names nothing, where `datasets` gives it.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```ts
import { DatasetCard } from '@zukhruf/hugging-face';

const card = DatasetCard.parse(
  'README.md',
  `---
configs:
  - config_name: search
    data_files:
      - split: train
        path: data/train-*.parquet
      - split: test
        path: data/test.parquet
---
# Search queries
`,
);

const dataset = card.resolve([
  'README.md',
  'data/notes.txt',
  'data/test.parquet',
  'data/train-00000-of-00002.parquet',
  'data/train-00001-of-00002.parquet',
]);

const search = dataset.config('search');
if (search?.kind === 'resolved') {
  search.splits.get('train'); // ['data/train-00000-of-00002.parquet', 'data/train-00001-of-00002.parquet']
  search.splits.get('test'); // ['data/test.parquet']
}
dataset.problems; // []
dataset.undeclared; // ['data/notes.txt']: a data file that no config claims
```

## Read a dataset from a folder

`DatasetRepository` takes a `FileSystem` of [`@zukhruf/fs`](../fs/README.md). Its name is the term of Hugging Face for a `README.md` with its data files, on the Hub or as a folder. Its `resolve` reads `README.md` and `.huggingface.yaml`, lists every file, and resolves. Each of the two files may be absent.

```ts
import { DirFileSystem } from '@zukhruf/fs';
import { DatasetRepository } from '@zukhruf/hugging-face';

const repository = new DatasetRepository(new DirFileSystem('datasets/search'));
const dataset = await repository.resolve();
dataset.card; // the DatasetCard that it read
dataset.configs; // the files or the problems of each config
```

## Resolve paths that you already have

`card.resolve(paths)` reads no disk. The paths can come from a listing of a commit or from a test. They are relative to the root of the dataset, and they name files only ([ADR 0003](./docs/adr/0003-the-resolver-takes-paths-and-reads-no-disk.md)).

Put a `.huggingface.yaml` over the card first, when there is one. Each of its top-level keys takes the place of the same key of the card, as `datasets` does it:

```ts
const dataset = card.replacedBy('.huggingface.yaml', yaml).resolve(paths);
dataset.card.configsFile; // '.huggingface.yaml' when the YAML has the key configs, or else 'README.md'
```

## Handle a refused config

A config is `resolved` or `refused`. A bad config does not hide a good one, so its problems are values and not a throw.

```ts
for (const config of dataset.configs) {
  if (config.kind === 'refused')
    for (const { message } of config.problems)
      console.error(`${dataset.card.configsFile}: ${message}`);
  else for (const [split, files] of config.splits) read(split, files); // read: your own reader
}
```

For a card whose split `test` names `data/test-*`, when no file matches, it prints:

```
README.md: the split "test" of the config "search" names "data/test-*", which matches no data file
```

The `message` of a problem is a reason: it names the config, starts in lower case and has no full stop. A problem with several files has one `message` that names them all. Each name is given by `quote` of `@zukhruf/errors`: in quote marks, with its escapes, and cut after 128 characters. A line feed or a carriage return in a name is an escape, so it breaks no line. The other line breaks of Unicode (U+0085, U+2028 and U+2029) stay as they are. The fields of the problem have the whole names. Read `kind` to decide ([ADR 0008](./docs/adr/0008-a-problem-carries-its-sentence-and-the-rule-of-a-split-name-is-public.md)).

The `message` names no file, because the configs can come from two. `card.configsFile` is the file that gave them: `.huggingface.yaml` when that file has the key `configs`, also with an empty list, or else `README.md`. Put it before the `message` ([ADR 0009](./docs/adr/0009-the-card-names-the-file-of-its-configs-and-a-message-is-a-reason-with-no-file.md)).

`dataset.problems` has the problems of every refused config. `dataset.undeclared` is no problem of a config: the author of the card left those files out. It never repeats a problem: a refused config still claims the files that its patterns match, and a config with no patterns claims every data file below its `data_dir` or the root. A pattern refused as `unsupported-pattern` is not matched, so it claims no file, and neither does a pattern or a search refused for its `data_dir`, as `unsupported-data-dir`. The package only reports both. The rule "a dataset must have a card that declares every data file" (#9426) belongs to the callers that want it.

## Read a dataset with no card

A text with no front matter is a card with no config, and a missing `README.md` is `DatasetCard.parse('README.md', '')` ([ADR 0002](./docs/adr/0002-a-text-with-no-front-matter-is-a-card-with-no-config.md)). Such a card resolves to one config, `default`. Its files are found by the search of `datasets`, and folders never become configs. A config that declares no `data_files`, or gives the key no value, is resolved by the same search, below its `data_dir`.

The search guesses from names. When its winning rule leaves a data file out, the config is refused with `unplaced-files` ([ADR 0005](./docs/adr/0005-the-search-of-a-config-with-no-data-files-refuses-what-it-would-leave-out.md)). Files that `datasets` skips by their names, such as hidden ones, do not refuse it.

## Write a card

A card is immutable. `withSplit` gives a new card with the path of the split in the config, and `toString` gives the text of the file. The configs of the new card are sorted by name, as `datasets` writes them. The default config has no place of its own. On a config that declares no `data_files`, `withSplit` declares that split alone: the search no longer runs, and the files that it found are `undeclared`.

```ts
const written = card.withSplit(
  'search',
  'validation',
  'data/validation.parquet',
);
await writeFile('README.md', written.toString()); // of node:fs/promises
```

`withSplits` gives the config these splits and no other, in their order. The other keys of the config stay, such as `data_dir` and `default`, and each path is relative to the `data_dir` ([ADR 0007](./docs/adr/0007-the-splits-of-a-config-are-replaced-together-and-its-other-keys-stay.md)):

```ts
const split = card.withSplits(
  'search',
  new Map([
    ['train', ['data/train-0.parquet', 'data/train-1.parquet']],
    ['validation', ['data/validation.parquet']],
  ]),
);
split.config('search')?.patterns?.has('test'); // false
```

Both give a card that `parse` accepts, or throw a `RangeError`. They refuse a config name with a character such as `/`, a name that `isSplitName` refuses for a split, and a path from the root of the disk, with an empty, `.` or `..` part, or with a lone surrogate. They also refuse a new config named `default` beside a config with `default: true`, since the card would have two default configs. `withSplits` also refuses a map with no split.

A card comes back from its own text: `DatasetCard.parse(name, card.toString())` equals `card`. A card with no YAML key writes its text alone, with no `---` block. Only when that text would itself read as front matter does the empty block `---`, `{}`, `---` come first. So a new card starts from its text:

```ts
const created = DatasetCard.parse('README.md', '# Search queries\n').withSplit(
  'search',
  'train',
  'data/train.parquet',
);
```

## Check a split name before you write files

`isSplitName` says whether `datasets` takes a name for a split: words of letters, digits and underscores, joined by dots. The letters can be of any script, as `\w` of Python takes them. They are those of the Unicode version of the running Node.js, so a name with a character that a newer Unicode version added can pass here and fail in a `datasets` that runs on an older Python. A builder of a dataset asks it before it writes the files of the split.

```ts
import { isSplitName } from '@zukhruf/hugging-face';

isSplitName('train.clean'); // true
isSplitName('données'); // true
isSplitName('held-out'); // false: a dash
isSplitName('my split'); // false: a space
```

## What happens underneath

The line numbers are those of `datasets` 5.2.0, `huggingface_hub` 2.8.0 (`repocard.py`) and fsspec 2026.9.0. The answers of `datasets` were recorded on 2026-12-25, one folder for each case, in [`datasets-5.2.0.json`](./src/testing/datasets-5.2.0.json), and those of fsspec in [`glob-translate.json`](./src/testing/glob-translate.json). The tests of this package run each recorded case, and hold the answer where the package differs on purpose. [Ported from `datasets`](./docs/ported-from-datasets.md) gives the reason of each difference.

| Call                         | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Source                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `parse`                      | The front matter is what `REGEX_YAML_BLOCK` matches. No match gives a card with no config. The YAML is read as version 1.1, the version of PyYAML. Broken YAML, a key written twice and an alias inside its own anchor are refused                                                                                                                                                                                                                                                                                                                                                                                                                                   | `repocard.py:34`                                     |
|                              | `configs` is a list, and each item has a `config_name`. An empty list is as absent. One name twice is refused, and so is a name that is no text in YAML 1.1 (`yes`, a date) or that has one of `<`, `>`, `:`, `/`, `\`, `\|`, `?` and `*`                                                                                                                                                                                                                                                                                                                                                                                                                            | `utils/metadata.py:143-164`                          |
|                              | A config is a default one by its name `default` or by `default: true`. Two default configs are refused, and so is a `default` that is no boolean, such as `1`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `utils/metadata.py:179-189`                          |
|                              | `data_files` is a string, a list of strings, or a list of `{ split, path }`. A string or a list of strings is the split `train`. A third key, a mix, a split twice, a split that `isSplitName` refuses, `data_files: []` and `path: []` are refused in every config. `data_files` with no value is as absent                                                                                                                                                                                                                                                                                                                                                         | `data_files.py:123-161`, `utils/metadata.py:52-100`  |
|                              | The patterns are relative to `data_dir`, when the config has one. One slash at the end of `data_dir`, or of any path or glob, is dropped: `d/` is `d`, and `*.parquet/` is `*.parquet`. A path from the root of the disk, with an empty, `.` or `..` part, or with a lone surrogate, is refused (#10865, #11407)                                                                                                                                                                                                                                                                                                                                                     | `load.py:329-330`                                    |
| `replacedBy`                 | Each top-level key of the YAML takes the place of the card's own. `configsFile` is the name of the YAML when it has the key `configs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `load.py:424-432`                                    |
| `resolve`, declared patterns | A path with none of `*`, `?` and `[` is compared as text. Any other is a glob, matched by `minimatch` with braces off, so braces and `+( )` are literal. Five features that it reads in another way than fsspec give `unsupported-pattern`: `[^x]`, `[[:class:]]`, a backslash, a `**` inside a part and a negated class `[!x]` ([ADR 0004](./docs/adr/0004-a-glob-is-matched-by-minimatch-with-braces-off-and-pattern-features-are-refused.md)). The rule reads the pattern with its `data_dir` in front. A feature that is in the `data_dir` gives one `unsupported-data-dir` for the config, and both problems come when both have one                            | `fsspec/utils.py:784-821`                            |
|                              | Skipped, unless the pattern has as many such parts: hidden files and folders, and folders whose name starts with `__`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `data_files.py:164-256`                              |
|                              | Skipped, unless it is the base name of the pattern: `README.md`, `config.json`, `dataset_info.json`, `dataset_infos.json`, `dummy_data.zip`, `dataset_dict.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `data_files.py:109-116`, `:359`                      |
|                              | A file that is no data file is skipped. Any suffix of the name can make it one, and the case matters: `a.csv.gz` is a data file, `a.PARQUET` is not. No format is chosen ([ADR 0006](./docs/adr/0006-a-data-file-is-a-file-of-the-table-and-text-builders.md))                                                                                                                                                                                                                                                                                                                                                                                                       | `load.py:219-247` chooses one                        |
|                              | A pattern with no data file gives `unmatched-pattern`, a glob too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `data_files.py:625-627` is silent for a glob         |
|                              | The files come in the order of the patterns, and the matches of one glob in the order of their UTF-8 bytes. A file that two patterns match comes twice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `data_files.py:614-629`                              |
| `resolve`, no `data_files`   | The search below `data_dir` or the root. The first rule that matches a file wins, data file or not: (1) `data/<split>-NNNNN-of-NNNNN*.*`, with any split name, where one that `isSplitName` refuses gives `refused-split-name`; (2) a `.eval` file; (3) `task.toml` or `instruction.md`; (4) a folder named by a split keyword; (5) a file named by one; (6) every file is `train`. Then only data files are given, and a file that two patterns of the rule match comes twice. The splits come as `train`, `validation`, `test`, then the others sorted. The `data_dir` can be a glob, and one with a feature of `unsupported-pattern` gives `unsupported-data-dir` | `data_files.py:41-107`, `:259-300`                   |
|                              | A data file that the winning rule leaves out gives `unplaced-files`, also when the winner places no data file at all. A hidden file, a file in a hidden or `__` folder and the six ignored names are never in it. When (2) or (3) wins, its files give `unsupported-files`, and the data files beside them give `unplaced-files` too. The files of a problem are in byte order                                                                                                                                                                                                                                                                                       | `datasets` drops the first with no message           |
|                              | A card with no config gives one config, `default`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `load.py:465-472`                                    |
| `undeclared`                 | The data files that no config claims, in byte order. A config with patterns claims each file that one of them matches, also when another of its patterns is a problem. A config with no patterns claims every data file below its `data_dir` or the root, whatever its search gave. A pattern refused as `unsupported-pattern` claims no file, and neither does a pattern or a search refused for its `data_dir`, as `unsupported-data-dir`. A hidden file, a file in a hidden or `__` folder and the six ignored names are never undeclared: `datasets` skips them                                                                                                  | `datasets` leaves them unread with no message        |
| `DatasetRepository#resolve`  | `README.md` and `.huggingface.yaml` are read, and each may be absent. Every file is listed once, and `resolve` of the card gets the paths                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `load_dataset_builder(folder)`                       |
| `withSplit`                  | A new config, or the entry of the split replaced. The other splits and keys stay. A config with no `data_files` gets that split alone. The configs are sorted by name. A card that `parse` would refuse is a `RangeError`                                                                                                                                                                                                                                                                                                                                                                                                                                            | `utils/metadata.py:166-177`                          |
| `withSplits`                 | The config gets the splits of the map and no other, in their order, or it is a new config. Its other keys stay, where `datasets` drops them. The rest is as for `withSplit`, and a map with no split is a `RangeError`                                                                                                                                                                                                                                                                                                                                                                                                                                               | `dataset_dict.py:2642`, `arrow_dataset.py:6993-7009` |
| `isSplitName`                | Words joined by dots. A word has letters, digits and underscores, of any script. The letters and digits are those of the Unicode version of the running Node.js, so a name with a character that a newer Unicode version added can pass here and fail in a `datasets` that runs on an older Python                                                                                                                                                                                                                                                                                                                                                                   | `naming.py:29`                                       |

The split keywords are `train` and `training`; `validation`, `valid`, `dev` and `val`; `test`, `testing`, `eval` and `evaluation` (`data_files.py:43-47`). They are case-sensitive.

## Errors

| Error                        | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | What the caller does                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `RefusedCardError`           | Thrown, and rejected by `DatasetRepository#resolve`: the text of the card or of `.huggingface.yaml` breaks a rule of `parse`. Its message is one line that starts with the file, and has the line of the file when the fault has a place in the YAML: `README.md: line 4: the YAML cannot be read: Map keys must be unique`, `README.md: the configs are a list, not 1`. A line feed or a carriage return that the YAML parser quotes from the text is written as `\n` | Tell the author. Nothing else can be said about the dataset |
| `RangeError`                 | Thrown: `withSplit` or `withSplits` would give a card that `parse` refuses                                                                                                                                                                                                                                                                                                                                                                                             | Fix the code                                                |
| `TypeError`                  | Thrown: `resolve` got a path that `isValidName` of `@zukhruf/fs` refuses                                                                                                                                                                                                                                                                                                                                                                                               | Fix the code                                                |
| An error of the `FileSystem` | Rejected by `DatasetRepository#resolve`, as it is. A root that is not there is one. A `README.md` that is there and cannot be read is not "no card"                                                                                                                                                                                                                                                                                                                    | What the caller does for its file system                    |

`RefusedCardError` is an abstract family. The class that is thrown says what the author does:

| Class                    | What the author does                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `CardYamlError`          | Repairs the YAML. The error of the parser is the `cause`                              |
| `CardAliasError`         | Points the alias at an anchor that is set before it                                   |
| `CardValueError`         | Writes the value that is expected, such as a list for `configs` or a text for `split` |
| `CardRepeatError`        | Removes or renames one of two configs, or of two splits of a config, with one name    |
| `TwoDefaultConfigsError` | Takes the default from one of two configs                                             |
| `CardNameError`          | Renames a config or a split                                                           |
| `CardPathError`          | Writes a path relative to the root of the dataset                                     |

A problem is a value of a refused config, and never thrown. Its `message` is the reason, and `configsFile` of the card is the file to print before it:

| Problem                | When                                                                                                                                                                                                                                    | What the caller does                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `unmatched-pattern`    | A path or a glob of a split matches no data file                                                                                                                                                                                        | Fix the card, or bring the file. A download can be partial |
| `unsupported-pattern`  | A glob, or a path below a `data_dir` that is a glob, has `[^x]`, `[[:class:]]`, a backslash, a `**` inside a part or a negated class `[!x]`                                                                                             | Write the pattern another way, or name the files           |
| `unsupported-data-dir` | The `data_dir` has one of the same five features, with or without `data_files`. One problem for the config. A `data_dir` with a backslash and no `*`, `?` or `[` is refused only for the search and for a glob, not for a declared path | Write the `data_dir` another way                           |
| `unplaced-files`       | The winning rule of the search left data files out                                                                                                                                                                                      | Add `configs` to the card                                  |
| `unsupported-files`    | The winning rule of the search is the one of the `eval` or `harbor` builder. `unplaced-files` comes beside it when there are data files                                                                                                 | Add `configs`. This is not a table dataset                 |
| `refused-split-name`   | The search read a split from the name of a file, which `datasets` does not take as the name of a split, such as `held-out` or `my split`                                                                                                | Rename the file, or add `configs`                          |
| `no-data-files`        | The search found no data file, and no file of those two builders                                                                                                                                                                        | The folder is no dataset                                   |

## What the package does not do

Never:

- **It reads no rows.** Parquet, JSON Lines and CSV belong to the readers of the callers.
- **It gives no column types and no `dataset_info`.** The schema is in the Parquet files ([ADR 0008 of `@capricious/collections`](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0008-a-hugging-face-dataset-layout-writes-parquet-whose-schema-types-each-column.md)).
- **It is no client of the Hub.** `@huggingface/hub` is one, and the `hf` CLI downloads ([fs ADR 0018](../fs/docs/adr/0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md)).
- **It knows no test collection.** The config names of MTEB and `MtebLayout` are in [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme).
- **It does not choose which builder reads a file.** Each reader refuses what it cannot read.
- **It does not say that a dataset must have a card.** The Nx dataset check holds that rule and knows which entries of a project are code (#9426).

Later, each with its trigger:

- **A download at a commit through `hf`** (#9363): at its third place. Two places exist today.
- **Writers of card metadata**, such as `license` and `pretty_name` (#9389, waiting).
- **The layout of the Hub cache.** Two places know it, `@zukhruf/model-discovery` and elt, and they share three facts only. At a third place, `@huggingface/hub` is the first candidate home.
- **The media and archive builders**, such as `imagefolder` and `webdataset`. They add rules of their own, such as labels from folder names. Until then a pattern that matches only media files, or only a `.zip`, gives `unmatched-pattern`.
- **The files of `conll`, `xml`, `hdf5`, `lance`, `tsfile` and `vortex`**: when a consumer reads one. Until then they are no data files.
- **Model cards.**

## Who uses it

`@zukhruf/nx`, elt, two packages of capricious and mteb use the package:

| Consumer                                           | How                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Record                                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| capricious, `MtebLayout` of `packages/collections` | `DatasetRepository#resolve`, then the files of a split; `withSplit`, `withSplits` and `toString` for a write; `isSplitName` for its split; `configsFile` of the card before the `message` of a problem and before its own texts in its errors, and to see whether `.huggingface.yaml` has the configs (`src/mteb-layout.ts`, `src/mteb-named-files.ts`). It was `HfDatasetLayout` of `@zukhruf/evals`, which does not use this package since f6504c060 | #11270, [ADR 0001](./docs/adr/0001-the-dataset-card-and-its-data-files-are-a-package-since-elt-needs-them-without-evals.md)     |
| The dataset check and generator of `@zukhruf/nx`   | `configsFile` of the card, the `message` of each of the `problems`, and `undeclared`, beside its own rule; `withSplit` for a new card                                                                                                                                                                                                                                                                                                                  | #9426, [ADR 0003](./docs/adr/0003-the-resolver-takes-paths-and-reads-no-disk.md)                                                |
| elt, `@eltjs/sdk-hugging-face-dataset`             | `parse`, `replacedBy`, `resolve` with the paths of a commit or a folder; `patterns` to know which configs search                                                                                                                                                                                                                                                                                                                                       | elt #10078, [ADR 0001](./docs/adr/0001-the-dataset-card-and-its-data-files-are-a-package-since-elt-needs-them-without-evals.md) |
| capricious, `packages/datasets`                    | `withSplit` to write a release, `DatasetRepository#resolve` to check it, `configsFile` of the card before the `message` of each of the `problems` and in the line of each `undeclared` file, in its error, `patterns` to list the splits of a config; `isSplitName` for the name of a split                                                                                                                                                            | capricious #10995, #11349, cc24bfc                                                                                              |
| mteb, `RetrievalDatasetLoader`                     | `parse` and `patterns` only, since its repository gives no listing                                                                                                                                                                                                                                                                                                                                                                                     | mteb #10996                                                                                                                     |

## The same concepts in other systems

| Concept                                       | Other systems                                                                                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DatasetCard`                                 | `DatasetCard` of `huggingface_hub` (`repocard.py:420`)                                                                                                                                     |
| `card.configs`                                | `MetadataConfigs` of `datasets` (`utils/metadata.py:46-189`); `get_dataset_config_names(folder)`                                                                                           |
| `DatasetConfig.patterns`                      | `sanitize_patterns` (`data_files.py:123-161`) and `DataFilesPatternsDict` (`:796`)                                                                                                         |
| `new DatasetRepository(fileSystem).resolve()` | `load_dataset_builder(folder)`                                                                                                                                                             |
| `ConfigFiles.splits`                          | `builder.config.data_files`, a `DataFilesDict` (`data_files.py:650`)                                                                                                                       |
| `isSplitName`                                 | `_split_re` of `datasets` (`naming.py:29`), which `NamedSplit` checks (`splits.py:372`)                                                                                                    |
| `DataFilesProblem.message`                    | `message` of an issue of zod and of a message of ESLint                                                                                                                                    |
| `resolve(paths)`                              | `resolve_pattern` (`data_files.py:303-406`), which lists a file system. .NET's `Matcher.Match` of `Microsoft.Extensions.FileSystemGlobbing` matches given paths (from memory, not checked) |

## Why no npm package does this

Read on 2026-12-25, each at its newest version. Node.js 26.15.0 has no YAML and no front matter, and its `path.posix.matchesGlob` cannot take braces as text (probed).

| Package                       | Why it does not fit                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `@huggingface/hub` 2.19.0     | Has the type of a card that the Hub parsed on its server. It has no YAML parser, no front matter reader and no pattern resolver |
| `@huggingface/tasks` 0.22.77  | Tables of tasks and libraries. No card reader                                                                                   |
| `@huggingface/lerobot` 0.0.14 | Reads LeRobot datasets only                                                                                                     |
| `@huggingface/datasets`       | Does not exist (404)                                                                                                            |

Two tools that are no npm packages do not fit either (reviewed on 2026-12-26, #11294):

| Tool                                              | Why it does not fit                                                                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| The DuckDB extension that `hf datasets sql` loads | Asks `/parquet` of the dataset viewer. That gives converted files, and of the head only: that endpoint ignored a false revision |
| `HfFileSystem.glob` of Python                     | Matches one glob, also at a commit. It knows no configs and has no skip rules                                                   |

Two packages do a part of the work and are dependencies: `yaml` parses the front matter, and `minimatch` matches the globs. The pattern features that `minimatch` reads in another way than fsspec are refused ([ADR 0004](./docs/adr/0004-a-glob-is-matched-by-minimatch-with-braces-off-and-pattern-features-are-refused.md)).

## API

```ts
import type { FileSystem } from '@zukhruf/fs';

/** README.md of a dataset repository: YAML front matter, then text. Immutable. */
export class DatasetCard {
  /** Text with no front matter is a card with no config that keeps the whole text. A missing README.md is parse(name, ''). Throws RefusedCardError. */
  static parse(name: string, text: string): DatasetCard;
  /** The card with each top-level key of this YAML in place of its own, as datasets applies `.huggingface.yaml`. Throws RefusedCardError. */
  replacedBy(name: string, yaml: string): DatasetCard;
  /** The name of the file whose `configs` this card holds: that of `parse`, or that of `replacedBy` when its YAML has the key `configs`. A line about a problem is `${card.configsFile}: ${message}`. */
  readonly configsFile: string;
  /** In the order of the card. A name that is no text, or that datasets refuses, is a RefusedCardError. */
  readonly configs: readonly DatasetConfig[];
  config(name: string): DatasetConfig | undefined;
  /** As push_to_hub merges a config: the configs of the new card are sorted by name. A RangeError when parse would refuse the new card. */
  withSplit(config: string, split: string, path: string): DatasetCard;
  /** As push_to_hub of a DatasetDict writes a config: with these splits and no other. The other keys of the config stay. A RangeError when parse would refuse the new card, as it refuses a config with no split here. */
  withSplits(config: string, splits: DataFilesPatterns): DatasetCard;
  /** The files of each config among these paths, relative to the root, files only. Reads no disk. A TypeError for a path that `isValidName` of `@zukhruf/fs` refuses. */
  resolve(paths: Iterable<string>): DatasetFiles;
  /** The text of the file. parse(name, card.toString()) equals the card. A card with no YAML key is its text alone, after an empty block only when that text would read as front matter. */
  toString(): string;
}

/** One entry of `configs`. Exported as a type: a DatasetCard makes it. */
export class DatasetConfig {
  /** `config_name`. */
  readonly name: string;
  /** `data_dir`; the patterns are relative to it. */
  readonly dataDir: string | undefined;
  /** `data_files`. undefined: the key is absent or has no value, so the search finds the files. */
  readonly patterns: DataFilesPatterns | undefined;
}

/** split → paths and globs. Never empty: `data_files: []` and `path: []` are a RefusedCardError. */
export type DataFilesPatterns = ReadonlyMap<
  string,
  readonly [string, ...string[]]
>;

/** A dataset repository as a folder: README.md, .huggingface.yaml and the data files. */
export class DatasetRepository {
  constructor(fileSystem: FileSystem);
  /** Reads README.md and .huggingface.yaml (each may be absent), lists every file, resolves. Rejects with RefusedCardError; every other error is the file system's own. */
  resolve(): Promise<DatasetFiles>;
}

/** The files of each config of one repository, by the rules of datasets. Exported as a type: `resolve` makes it. */
export class DatasetFiles {
  readonly card: DatasetCard;
  /** One for each config of the card, in its order; a card with no config gives the one config `default`. */
  readonly configs: readonly ConfigFiles[];
  config(name: string): ConfigFiles | undefined;
  /** Of every refused config. */
  readonly problems: readonly DataFilesProblem[];
  /** Data files that no config claims, in byte order. A refused config claims its files too, so no file is here and in a problem. A file that a glob passes over by its name, such as a hidden one, is not here either. */
  readonly undeclared: readonly string[];
}

export type ConfigFiles =
  | {
      readonly kind: 'resolved';
      readonly name: string;
      readonly splits: DataFiles;
    }
  | {
      readonly kind: 'refused';
      readonly name: string;
      readonly problems: readonly [DataFilesProblem, ...DataFilesProblem[]];
    };

/** split → files relative to the root: the order of the patterns, the matches of each glob in byte order, a file that two patterns match twice. */
export type DataFiles = ReadonlyMap<string, readonly [string, ...string[]]>;

export type DataFilesProblem = {
  /** Why the config gives no files, with no file name and no full stop: `${card.configsFile}: ${message}` is the whole line. */
  readonly message: string;
} & (
  | {
      readonly kind: 'unmatched-pattern';
      readonly config: string;
      readonly split: string;
      readonly pattern: string;
    }
  | {
      readonly kind: 'unsupported-pattern';
      readonly config: string;
      readonly split: string;
      readonly pattern: string;
    }
  | {
      readonly kind: 'unsupported-data-dir';
      readonly config: string;
      readonly dataDir: string;
    }
  | {
      readonly kind: 'unplaced-files';
      readonly config: string;
      readonly files: readonly [string, ...string[]];
    }
  | {
      readonly kind: 'unsupported-files';
      readonly config: string;
      readonly files: readonly [string, ...string[]];
    }
  | {
      readonly kind: 'refused-split-name';
      readonly config: string;
      readonly file: string;
      readonly split: string;
    }
  | { readonly kind: 'no-data-files'; readonly config: string }
);

/** Whether Hugging Face datasets takes the name for a split. The letters and digits are those of the Unicode version of the running Node.js, so a name with a character that a newer Unicode version added can pass here and fail in a `datasets` that runs on an older Python. */
export function isSplitName(name: string): boolean;

/** A family: only a leaf is thrown. */
export abstract class RefusedCardError extends Error {
  abstract readonly name:
    | 'CardYamlError'
    | 'CardAliasError'
    | 'CardValueError'
    | 'CardRepeatError'
    | 'TwoDefaultConfigsError'
    | 'CardNameError'
    | 'CardPathError';
}
/** One of the seven leaves. Each has a constructor that takes the facts, and writes the sentence. */
export class CardYamlError extends RefusedCardError {
  readonly name: 'CardYamlError';
}
```

`DatasetCard` and `DatasetConfig` are Value Objects (Evans).

## Documentation

**Reference**

- [Ported from `datasets`](./docs/ported-from-datasets.md): what is ported, what is left out, and each difference with its reason.

**Decisions**

- [ADR 0001](./docs/adr/0001-the-dataset-card-and-its-data-files-are-a-package-since-elt-needs-them-without-evals.md): the dataset card and its data files are a package, since elt needs them without evals.
- [ADR 0002](./docs/adr/0002-a-text-with-no-front-matter-is-a-card-with-no-config.md): a text with no front matter is a card with no config.
- [ADR 0003](./docs/adr/0003-the-resolver-takes-paths-and-reads-no-disk.md): the resolver takes paths and reads no disk (accepted; changed in part 2026-12-26: `@zukhruf/fs` has the walk).
- [ADR 0004](./docs/adr/0004-a-glob-is-matched-by-minimatch-with-braces-off-and-pattern-features-are-refused.md): a glob is matched by minimatch with braces off, and pattern features are refused (changed in part by ADR 0008).
- [ADR 0005](./docs/adr/0005-the-search-of-a-config-with-no-data-files-refuses-what-it-would-leave-out.md): the search of a config with no data_files refuses what it would leave out.
- [ADR 0006](./docs/adr/0006-a-data-file-is-a-file-of-the-table-and-text-builders.md): a data file is a file of the table and text builders.
- [ADR 0007](./docs/adr/0007-the-splits-of-a-config-are-replaced-together-and-its-other-keys-stay.md): the splits of a config are replaced together, and its other keys stay.
- [ADR 0008](./docs/adr/0008-a-problem-carries-its-sentence-and-the-rule-of-a-split-name-is-public.md): a problem carries its sentence, and the rule of a split name is public (changed in part by ADR 0009).
- [ADR 0009](./docs/adr/0009-the-card-names-the-file-of-its-configs-and-a-message-is-a-reason-with-no-file.md): the card names the file of its configs, and a message is a reason with no file.
