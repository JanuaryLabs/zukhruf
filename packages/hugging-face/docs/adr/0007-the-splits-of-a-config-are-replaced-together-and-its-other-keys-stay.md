# The splits of a config are replaced together, and its other keys stay

Status: Accepted 2026-12-25 (backlog #9635).

Decision-makers: the zukhruf sessions of 2026-12-25, from the source of `datasets` and the recorded cards below. The coordinating session chose the method over the options below.

`DatasetCard` could add a split to a config or replace one (`withSplit`), and could not take one out. The splits of a config do change: a table is split again, two files become one, or a split moves to a new name. `datasets` has these operations:

| Operation of `datasets` 5.2.0              | What it does to `data_files`                                                                                 | Source                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `Dataset.push_to_hub(repo, config, split)` | Keeps the other splits, and adds or replaces this one                                                        | `arrow_dataset.py:6795`, `:6993-7009`                |
| `DatasetDict.push_to_hub(repo, config)`    | Passes `remove_other_splits=True`: the config gets the splits of the dictionary and no other, in their order | `dataset_dict.py:2642`, `arrow_dataset.py:6993-7009` |
| `delete_from_hub(repo, config)`            | Takes the whole config out                                                                                   | `hub.py:21`                                          |

## Decision

`card.withSplits(config, splits)` gives a new card whose config has these splits and no other, in the order of the map. It is the second operation, and `withSplit`, the first, is one line over it.

1. **A config that the card lacks is added**, and the configs are sorted by name, as for `withSplit`.
2. **A config whose `data_files` is a path or a list of paths**, which is the split `train`, or that has no `data_files`, gets the list form `{ split, path }`. The split `train` stays only when the map has it.
3. **Every other key of the config stays**: `data_dir`, `default`, `columns`, `features`, `version` and any key that the package does not know. The paths of the map are relative to the `data_dir`, as the paths of a card are.
4. **A map with no split is a `RangeError`**, as every card that `parse` refuses. `data_files: []` is refused in every config ([ported from `datasets`](../ported-from-datasets.md)), and taking a config out is another operation, for which nobody has asked.

## Considered Options

- **Drop the other keys of the config, as `datasets` does.** Both of its pushes write the entry again with `data_files` alone, and with `default` only when the caller asks for it (`arrow_dataset.py:7001-7028`; recorded under `written`: `config-with-other-keys`). It writes each file below a folder of its own, so an old `data_dir` would be wrong for it. This method takes paths that the caller gives, and a lost `data_dir` would point them at other files with no error. `withSplit` keeps the keys already.
- **`withoutSplit(config, split)`.** No function of `datasets` takes one split out. Taking out the last one would be an error of its own, and a caller that changes several splits would make several cards to get one.
- **No method: `replacedBy` with the configs as YAML.** The caller writes every config again, and loses each key that `DatasetConfig` does not have. A probe lost `default: true` and `columns`.
- **A map with no split takes the config out.** A caller that computed no split by mistake would lose the config, its `data_dir` and its other keys with no error.

## Consequences

- `HfDatasetLayout` of `@zukhruf/evals` names a queries file for each split and drops the name of a file that nobody makes ([its ranking ADR 0027](../../../evals/docs/adr/ranking/0027-a-hugging-face-dataset-layout-gives-a-split-a-queries-file-of-its-own-unless-its-qrels-judge-each-of-its-queries.md)).
- The `RangeError` of `withSplit` says "parse would refuse the new card" in place of "withSplit would write a card that parse refuses", since both methods throw it.
- The files that a dropped split named stay in the repository, and `card.resolve` lists them as `undeclared`.

## Confirmation

[`dataset-card.test.ts`](../../src/dataset-card.test.ts) compares the text of the card with what `datasets` 5.2.0 writes, recorded on 2026-12-25 under `written` in [`datasets-5.2.0.json`](../../src/testing/datasets-5.2.0.json): `config-with-other-splits`, and `config-with-other-keys` after its other keys are taken out. A probe of the same day ran the card code of both pushes (`_get_updated_dataset_card`) over a card with a `data_dir`, a `default` and `columns`: with `remove_other_splits=True` the old splits were gone and the new ones came in the order of the dictionary, and with a dictionary of no split it wrote `data_files: []`.
