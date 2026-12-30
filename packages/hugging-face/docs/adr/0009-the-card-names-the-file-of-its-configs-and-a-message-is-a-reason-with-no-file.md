# The card names the file of its configs, and a message is a reason with no file

Amended on 2026-12-30 (#12062) for decision 4: `RefusedCardError` is an abstract family, and the class that is thrown is one of seven leaves, one for each next step of the author. A leaf takes the facts and writes the reason. The messages stay letter for letter, but for one, and `instanceof RefusedCardError` still catches each one. A split that is missing or is no text has no name to change, so it is a `CardValueError`, as a `data_dir` that is no text: `the config "a" has a split that is a text, not 1`. It was `the config "a" has the split 1, which datasets does not take as the name of a split: …`.

Status: Accepted 2026-12-27 (backlog #11534, #11542, #11604).

Decision-makers: Ezz, on 2026-12-27, who chose to do both items now, as one design: the new member and the new texts, and to give each name by `quote` in the same change. His choices of 2026-12-26 stand: a problem has a `message`, there are seven kinds, and a line of the Nx dataset check is the file, the sentence of the package and a full stop ([ADR 0008](./0008-a-problem-carries-its-sentence-and-the-rule-of-a-split-name-is-public.md)). The zukhruf session of that day, on the name of the member and on the words, from the sources below.

The configs of a dataset come from `README.md`, or from `.huggingface.yaml` when that file has the key `configs`. A caller could not learn which one, so each caller wrote `README.md` by hand. For a folder whose `.huggingface.yaml` names a file that is not there, the Nx dataset check sent the author to `README.md`, where the cause is not.

The texts had three more faults:

| Text                       | Fault                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| The `message` of a problem | It started with a capital, so a line with the file before it had a capital in its middle            |
| A refusal of broken YAML   | Its line number counted from the front matter, so line 4 of `README.md` was called line 3           |
| The same refusal           | It had five lines, with a part of the YAML and a `^`, where the check promises one line for a fault |

## Decision

1. **`DatasetCard` has `configsFile`**, the name of the file whose `configs` the card holds. `parse` gives its own name. `replacedBy` gives the name of its YAML when that YAML has the key `configs`, also when the key has an empty list or no value, and keeps the name of the card when it has not. `withSplit` and `withSplits` give the name of the card, since the text of the new card has every config.
2. **One constructor call sets `configsFile` and `configs`**, and a refusal of a config takes its file from the same value. So the file and the configs cannot disagree.
3. **The `message` of a `DataFilesProblem` is a reason**: it starts in lower case, and it has no file and no full stop. The whole line is `${card.configsFile}: ${message}`. Each name in it, of a config, a split, a pattern, a `data_dir` or a file, is given by `quote` of `@zukhruf/errors` ([errors ADR 0007](../../../errors/docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md)). A line feed or a carriage return in a name is an escape, so it breaks no line. The other line breaks of Unicode (U+0085, U+2028 and U+2029) stay as they are. The file names had no quote marks before. The rest of the words stay.
4. **The message of a `RefusedCardError` is one line with its file**: `<file>: line N: <reason>` or `<file>: <reason>`. `parse` and `replacedBy` get the name of the file, so the error can say it. Two messages of `yaml` quote raw text of the card, which can have a line break: a wrong escape and a key that an `!!omap` has twice. Each line feed, carriage return or pair of both in a message of `yaml` is written as the two characters `\n`. The name of an alias that is refused is given by `quote` too, so the words of `yaml` for an alias with no anchor end in `"nope"`, where `yaml` says `nope`.
5. **N is the line of the file.** It is the line where the fault starts. A refusal has it when the YAML cannot be read at one place, for an alias inside its own anchor, and for a merge key (`<<`) whose value is no mapping. For a bracket or a quote that is never closed, the fault is at the end of the text, as `yaml` places it, so in a `.huggingface.yaml` that ends in a line break N is the empty line after the last one. A refusal of a config names the config and no line. Three faults have no line, because `yaml` finds them after it parsed the text and gives no position: too many aliases, an `!!omap` that has a key twice through an alias, and a control character in an anchor inside a key.

## Considered Options

- **A `file` on each problem**, as `Pos` of Go's `scanner.Error`. All configs of a card come from one file, so one fact would be on the card and on each of its problems. This option is right if the configs of one card ever come from two files.
- **The file inside the `message`.** A caller with a sentence of its own, or with a list of problems, would have to cut the file out.
- **`reason` in place of `message`.** The new name breaks each caller and says no new fact.
- **`configsFile` on `DatasetFiles`.** A caller that has the card and no paths would not get it.
- **A type of the two names `README.md` and `.huggingface.yaml`.** `parse` takes any name. mteb gives it the name of the repository.

## Consequences

- No export, field or kind changes its name, so each caller compiles. A caller that prints a `message` puts `card.configsFile` before it. A test that holds a text takes the new one.
- The Nx dataset check names the right file in each line ([nx ADR 0037](../../../nx/docs/adr/0037-a-dataset-project-gets-a-dataset-target-that-checks-its-folder-against-its-card.md)).
- `configsFile` is a word of this package. `datasets` has none: it merges the YAML into the card and keeps no origin, and its error says `README.md` for both files ([Ported from `datasets`](../ported-from-datasets.md)).

## Confirmation

- [`dataset-card.test.ts`](../../src/dataset-card.test.ts) has the whole text of each refusal, the line of the file with lines before the front matter, with CRLF and with CR, and `configsFile` after `parse`, `replacedBy`, `withSplit` and `withSplits`. [`data-files-problem.test.ts`](../../src/data-files-problem.test.ts) has the whole `message` of each kind. [`check.test.ts`](../../../nx/src/dataset/scripts/check.test.ts) of nx runs the check over a folder whose `.huggingface.yaml` gives the configs. The new tests failed on the source before this change (2026-12-27, in memory).
- `yaml` 2.9.1 gives its message with no code frame with `prettyErrors: false`, and the line of a position with its `LineCounter`. The message can still have a line feed or a carriage return of the card, which the package writes as `\n`. The errors of `yaml` for an alias with no anchor and for a merge of a value that is no mapping have no position. The package finds the alias itself, before `yaml` makes the value, and says the words of `yaml`. For a merge, `yaml` decides and the package only finds the line: it looks for the pair after `yaml` threw the error, so a card that `yaml` reads is never refused for a merge and pays nothing for the search. Under `%YAML 1.2`, `yaml` reads `<<` as a key as any other, and so does the package. A check of each merge before `yaml` refused such a card, and took 12 seconds for 3,000 merges where the package now takes 0.5. On 300,000 random texts (2026-12-27), no refusal had a line feed or a carriage return, each refusal of a merge had a line, and no text that the package read before this change was refused.
- Sources, read on 2026-12-27: a list of problems keeps the file outside the message in Go ([`scanner.Error`](https://github.com/golang/go/blob/9affd0ffedd88def8409d99a04ac54a53fec1dc1/src/go/scanner/errors.go#L18)) and in ESLint ([`filePath` of a result](https://github.com/eslint/eslint/blob/1f911d79da7333141dcb4cc2ab6cd57da2aa9a11/lib/types/index.d.ts#L1345)). An error that is thrown says the file itself in Go ([`fs.PathError`](https://github.com/golang/go/blob/9affd0ffedd88def8409d99a04ac54a53fec1dc1/src/io/fs/fs.go#L268)). The order of file, line and reason is of the [GNU standard](https://github.com/coreutils/gnulib/blob/8682727b796eb810e023bcdbe9a92f3ae6089952/doc/standards.texi).
