# A problem carries its sentence, and the rule of a split name is public

Superseded in part on 2026-12-27 (#11534, #11542) for the form of the texts in decisions 1, 3 and 5 and for the line of the dataset check in the consequences. The `message` of a problem is a reason: it starts in lower case and names no file, and `configsFile` of the card is the file to put before it. The error of a refused card is one line that starts with its file ([ADR 0009](./0009-the-card-names-the-file-of-its-configs-and-a-message-is-a-reason-with-no-file.md)).

Status: Accepted 2026-12-26 (backlog #11001).

Decision-makers: Ezz, on 2026-12-26, who approved both additions to the API ("Both (Recommended)"), the words of the errors in decision 5 ("All three now (Recommended)") and the line of the dataset check ("File, then sentence (Recommended)"), gave a `data_dir` that is not supported a kind of its own ("Its own kind (Recommended)"), and said why the additions do not wait for a third consumer ("third consumer doesn't apply here since this is stdpackage"). The zukhruf session of that day, on the sentences and on one line for each problem, from the sources below.

A problem was a `kind` and the names that it is about, and each caller wrote its own sentence for it. `HfDatasetLayout` of `@zukhruf/evals` and the dataset check of `@zukhruf/nx` each had one `switch` over the six kinds of that time. The layout also had its own copy of the rule of a split name, since the package did not export it. The copies had drifted:

| Rule                   | In this package                     | In a copy                                                                    |
| ---------------------- | ----------------------------------- | ---------------------------------------------------------------------------- |
| The name of a split    | A letter or a number of any script  | ASCII only, so the layout refused `données`, which `datasets` takes          |
| Why a split is refused | The name does not match `_split_re` | Both said "which has a dash", also for `my split`, `a..b` and the empty name |

## Decision

1. **Each `DataFilesProblem` has a `message`**: one sentence that names the config and says why it gives no files, with no full stop at its end, as in the errors of the package. A caller prints it or puts it in an error, and reads `kind` to decide.
2. **One private function makes every problem** (`data-files-problem.ts`), so a kind has one sentence, and a new kind does not compile without one.
3. **A problem with several files has one sentence that names them all.**
4. **`isSplitName(name)` says whether `datasets` takes a name for a split.** `DatasetCard` and the search use it too. `\w` of `_split_re` is Python's, so `données` is a name, and `held-out`, `my split`, `a..b` and the empty name are none.
5. **The sentence of `refused-split-name` ends in "which datasets does not take as the name of a split"**, since a name can be refused for more than a dash. The errors that a caller gets for a refused name say the same words: the `RefusedCardError` of a card, the `RangeError` of `withSplit` and `withSplits`, which quotes it, and the `RangeError` of `HfDatasetLayout`. All of them said "no dash". The error of the card also gives the rule: a name is words of letters, digits and underscores, joined by dots.
6. **A `data_dir` that is not supported has a kind of its own, `unsupported-data-dir`, with `config` and `dataDir`.** It is the seventh kind. `dataDir` is the value of `DatasetConfig.dataDir`: the `data_dir` of the card, with no slash at its end. A config with no `data_files` declares no split and no pattern, but the problem was an `unsupported-pattern` with the split `train` and the pattern `[!a]/**` for `data_dir: "[!a]"`. The card had written neither, and a caller printed both. The split was also wrong: below `data_dir: "[b]"`, the file `b/test.csv` is of the split `test`. `unsupported-pattern` is for a pattern that a config declares for a split, and that has a refused feature itself. The new kind is given at two sites, once for the config:
   - **The search** of a config with no `data_files` gives it when the `data_dir` has one of the five features of [ADR 0004](./0004-a-glob-is-matched-by-minimatch-with-braces-off-and-pattern-features-are-refused.md).
   - **The declared patterns** give it when one of them is refused below the `data_dir` and the `data_dir` has such a feature. The matcher gets the two joined by a slash, and no feature holds a slash, so each feature is in one of the two. `data_files: test.csv` below `[!a]` gives this problem alone, since `test.csv` has no feature. `data_files: "[!b]"` below `[!a]` gives both problems.

   A text with no `*`, `?` or `[` is compared as it is and never refused. So the path `test.csv` below `data_dir: 'a\b'` resolves, while the glob `*.csv` and the search are refused there for the `data_dir`.

## Considered Options

- **Keep the copies and mirror each fix.** That is the rule for a second copy with no home. Here the package is the home of both facts.
- **A function `describe(problem)`.** Each caller would have to find it and call it. The issue of zod and the message of ESLint carry their text.
- **Export the regular expression.** A caller could read its `source` and build on it. The question is yes or no.
- **One problem for each file.** A search that leaves out 300 files is one fault of one config, with one repair. The issue `unrecognized_keys` of zod has one message and `keys: string[]`.
- **Correct the sentence of the `data_dir` only, and keep `unsupported-pattern`.** The message and the fields would then disagree, and a caller that reads the fields still prints false ones.
- **An optional `split` on `unsupported-pattern`.** One kind would hold two facts, and each caller would test for the split that is not there.

## Consequences

- Code outside the package that makes a `DataFilesProblem` adds a `message`. That is `@eltjs/sdk-hugging-face-dataset` alone.
- A caller with a `switch` over every kind adds the case `unsupported-data-dir`. A caller that prints the `message` changes nothing.
- `HfDatasetLayout` takes each split name that `datasets` takes, such as `données`. No name that it took is refused.
- The dataset check of `@zukhruf/nx` prints one line for each problem: `README.md: `, this sentence and a full stop ([its ADR 0037](../../../nx/docs/adr/0037-a-dataset-project-gets-a-dataset-target-that-checks-its-folder-against-its-card.md)).

## Confirmation

- [`data-files-problem.test.ts`](../../src/data-files-problem.test.ts) has the whole sentence of each of the seven kinds. [`split-name.test.ts`](../../src/split-name.test.ts) has the answer of `isSplitName`, and of the search, for ten names. A change of each sentence, and the ASCII rule, made a test fail (2026-12-26, in memory). [`dataset-files.test.ts`](../../src/dataset-files.test.ts) has the split `test` below `data_dir: "[b]"`, and the path and the glob below `data_dir: 'a\b'`.
- A probe resolved 4,641 cards, each of 17 values of `data_dir` with no `data_files` and with 272 lists of one or two patterns, before and after the declared patterns got the new kind (2026-12-26). The same 482 resolved, with the same files, and the undeclared files of every card were the same.
- `datasets` checks a name with `re.match(_split_re, …)`, for a card (`utils/metadata.py:96`) and for the search (`data_files.py:280`). With the `_split_re` of the installed 5.2.0, on CPython 3.12, it took `train`, `données` and `a.b`, and refused `held-out`, `my split`, `a..b`, the empty name and `données` typed with a separate accent (2026-12-26). `NamedSplit` is another check, which also takes read instructions such as `train+test`. Of the ten names of the test, the recorded cases in [`datasets-5.2.0.json`](../../src/testing/datasets-5.2.0.json) hold `train` and `a..b` only.
- Sources: `_split_re` (`datasets/naming.py:29`); `finalizeIssue`, which gives each issue its message, and `$ZodIssueUnrecognizedKeys` of zod 4.6.7 (`v4/core/util.ts:957`, `v4/core/errors.ts:83-87`).
