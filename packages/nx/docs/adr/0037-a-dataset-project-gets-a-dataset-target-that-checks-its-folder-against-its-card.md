# A dataset project gets a dataset target that checks its folder against its card

Tests changed on 2026-12-30 (#11966): `check.test.ts` no longer has a case for a data file with another suffix or case, or for a file that `datasets` ignores by its name; of the refused paths `../x.jsonl` stays.

Amended on 2026-12-27 (#11534, #11542, #11604) for the file and the words of the lines. The configs come from `README.md`, or from `.huggingface.yaml` when that file has the key `configs`, and the check wrote `README.md` for both. It now writes `configsFile` of the card ([hugging-face ADR 0009](../../../hugging-face/docs/adr/0009-the-card-names-the-file-of-its-configs-and-a-message-is-a-reason-with-no-file.md)), here `<file>`. The table below takes the place of the table of 2026-12-25 (#10632) and of the example of 2026-12-26 (#11001).

| What                          | Line                                                                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A card that names no config   | `<file>: names no config. The configs of a Hugging Face dataset name the data files of each split.`                                                    |
| A `RefusedCardError`          | The message of the error, which starts with its file, and a full stop, such as `README.md: the configs are a list, not 1.`                             |
| A config with no `data_files` | `<file>: the config "<config>" declares no data_files.`                                                                                                |
| A problem                     | `<file>: `, the `message` and a full stop, such as `<file>: the config "<config>" names no data_files, and the search of datasets finds no data file.` |
| An undeclared data file       | `"<path>": no split of any config in <file> names this data file.`                                                                                     |

The form that Ezz chose on 2026-12-26 stays: the file, the sentence of the package, then a full stop. The sentence now starts in lower case. Each name of a config or a data file is given by `quote` of `@zukhruf/errors`. A line feed or a carriage return in a name is an escape, so it breaks no line. The other line breaks of Unicode (U+0085, U+2028 and U+2029) stay as they are. `quote` cuts a name after 128 characters, so two undeclared files whose paths share their first 128 characters print two equal lines, the cost that [errors ADR 0007](../../../errors/docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md) names.

Amended on 2026-12-26 (#11001) for the line of a problem of `@zukhruf/hugging-face`, in the table of the amendment of 2026-12-25 (#10632). The check prints one line for each problem: `README.md: `, the `message` of the problem ([hugging-face ADR 0008](../../../hugging-face/docs/adr/0008-a-problem-carries-its-sentence-and-the-rule-of-a-split-name-is-public.md)) and a full stop. An example is `README.md: The split "<split>" of the config "<config>" names "<path>", which matches no data file.` Ezz chose this form on 2026-12-26 ("File, then sentence (Recommended)"), so that the line reads as the other lines of the check do. A problem with several files is one line that names them all, where it was one line for each file, which started with that file. The other lines stay.

Amended on 2026-12-25 (#10865) for the `refused-card` line of decision 2: its message is not always that of `DatasetCard`'s error. `DatasetCard` accepts a split path with an empty, `.` or `..` part, such as `./corpus.jsonl` or `../corpus.jsonl`, and `validateDataset` refuses it, with one `refused-card` problem for each such path. The line is `README.md: ` and the message of that refusal, and the target fails on it as on every other problem.

Amended on 2026-12-25 (#10632) for the owner of the check: this area now holds the rule of #9426 and knows which entries of a project are no data, and `@zukhruf/evals` holds neither ([hugging-face ADR 0001](../../../hugging-face/docs/adr/0001-the-dataset-card-and-its-data-files-are-a-package-since-elt-needs-them-without-evals.md)). `validateDataset` is deleted. `scripts/check` resolves the project folder with `DatasetRepository` of `@zukhruf/hugging-face`, through a `DirFileSystem` whose listings leave out each `node_modules`, and at the root `src`, `dist`, `package.json`, `project.json` and `tsconfig*.json`. `@zukhruf/nx` depends on `@zukhruf/hugging-face` in place of `@zukhruf/evals`, so read the one for the other in decisions 3 and 4 and in the consequences below. The lines of decision 2 are now:

| What                                                                            | Line                                                                                                                                                  |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| No `README.md`, or a card that names no config                                  | `README.md names no config. A Hugging Face dataset has a card in README.md whose configs name the data files of each split.`                          |
| A `RefusedCardError`: the card or `.huggingface.yaml` breaks a rule             | The message of the error, which names the file. It is the only line, since no file is declared                                                        |
| A config with no `data_files`, also when the search of datasets finds its files | `README.md: the config <config> declares no data_files.`                                                                                              |
| A problem of `@zukhruf/hugging-face`                                            | One line, or one for each file of the problem, such as `README.md: the path <path> of the split <split> of the config <config> matches no data file.` |
| An undeclared data file                                                         | `<path>: no split of any config in README.md names this data file.`                                                                                   |

A split path with an empty, `.` or `..` part now refuses the card, so it is the only line. A data file is told as datasets tells it: by any suffix and with its case, so an undeclared `rows.csv.gz` now fails the check, and `rows.CSV` and a file that datasets ignores by its name, such as `dataset_info.json`, no longer do. [`check.test.ts`](../../src/dataset/scripts/check.test.ts) runs the script over a folder for each line.

Status: Accepted 2026-12-19 (zukhruf #9426 step 1d).

Decision-makers: Ezz (2026-12-19: every dataset in his repos is a Hugging Face dataset from day zero, enforced by a check; "A: split by owner"); the implementer session of #9426 step 1d, on the target's name, its inputs and its messages.

## Context

The rule of #9426 is that a project tagged `type:dataset` is a Hugging Face dataset: a `README.md` card whose `configs` name the data files of each split, and no data file outside them. Ezz split the check by owner:

| Owner             | Part                                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@zukhruf/eslint` | A project named `…dataset` carries the tag `type:dataset` (eslint ADR 0025).                                                                                                                                                          |
| `@zukhruf/evals`  | `validateDataset(fileSystem)` of `./hugging-face` gives the problems of a folder against its card ([evals ADR 0024](../../../evals/docs/adr/0024-a-dataset-folder-is-checked-against-its-card-by-the-subpath-that-owns-the-card.md)). |
| `@zukhruf/nx`     | A task runs that check on each `type:dataset` project and fails on a problem (this ADR).                                                                                                                                              |

The check is no lint rule. Zukhruf lints with eslint's source imported by path, and Nx loads that config before any build ([eslint ADR 0003](../../../eslint/docs/adr/0003-the-workspace-lints-with-source.md)), so a rule can import no workspace package by name: the first design, a rule that called `DatasetCard`, broke every nx command in a fresh clone. An Nx plugin has the same limit, since Nx loads it while it builds the graph. A task runs after the graph, so only the task's script may import `@zukhruf/evals`.

## Decision

1. **A new area, `@zukhruf/nx/dataset`, gives the target `dataset`** to each project root whose `project.json` `tags` or `package.json` `nx.tags` hold `type:dataset`. Nx merges the tags of both files, so the plugin reads both. The name is the area's, as `api-report` is the check of the api-report area, and it checks only: it writes nothing, so it has no `:update` twin ([ADR 0002](./0002-a-check-never-writes.md)).
2. **The target runs `scripts/check` of the area in the project root**: `node check.js` from the build that npm installs, `node --conditions=@zukhruf/source check.ts` in a workspace that holds this package as its source, as the test target runs its runner. The script reads the folder with `DirFileSystem('.')`, prints one line on stderr for each `DatasetProblem` and sets exit code 1 when there is one; with none it prints nothing and exits 0. Each line starts with the file it is about:

   | Problem           | Line                                                                                           |
   | ----------------- | ---------------------------------------------------------------------------------------------- |
   | `missing-card`    | `README.md: missing. A Hugging Face dataset has its card in README.md.`                        |
   | `refused-card`    | `README.md: <the message of DatasetCard's error>`                                              |
   | `unmatched-path`  | `README.md: the path <path> of the split <split> of the config <config> matches no data file.` |
   | `undeclared-file` | `<path>: no split of any config in README.md names this data file.`                            |

3. **The plugin module imports no `@zukhruf/evals`.** It reads manifests and finds paths only.
4. **The target is cached, with no outputs and no `dependsOn`.** Its inputs are `default`, the project's files, and the checker, from `scriptInputs` of `src/inputs/workspace-input.ts`, which the test area also uses for its runner: installed from npm, the lockfile entry of `@zukhruf/nx`, whose edges reach `@zukhruf/evals`; in a workspace that holds this package as its source, the script's file and, for each workspace package that `@zukhruf/nx` lists in its `dependencies`, `peerDependencies` and `optionalDependencies` and that those list in turn, its `package.json` and its `src` with the test files left out, and each installed package among them as an `externalDependencies` entry, as the lint area keys `@zukhruf/eslint` ([ADR 0006](./0006-lint-inputs-from-the-eslint-package.md)); outside the workspace, nothing, since Nx hashes no file there (#7054). The script runs from source in such a workspace and from the installed build elsewhere, so no build comes first.
5. **`init` writes the area into `nx.json`, and the `add-dataset-plugin` migration (0.8.676) adds it to a repo that ran `init` before**, right after the standard plugins before it, as `init` places each standard plugin; zukhruf registers it by path, so its graph loads the plugin from source on every nx command.

## Consequences

- A data file that no split names, a split path that matches nothing, a card that `DatasetCard` refuses or a missing card fails `nx run <project>:dataset`, and so `nx affected -t dataset` and `run-many -t dataset` in a repo's gate.
- `@zukhruf/nx` depends on `@zukhruf/evals`, and moves `@zukhruf/fs` from its dev dependencies to its dependencies, since the script imports both at run time.
- An edit of a data file, of the card or of the checker runs the target again; an edit of a test file of `@zukhruf/evals` does not.
- A new dataset project starts from the `dataset` generator (`nx g @zukhruf/nx:dataset <name>`), which writes the tag, a card from `DatasetCard` and an empty JSONL file for each split, so the target passes on its first run.
