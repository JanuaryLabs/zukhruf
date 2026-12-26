# A glob is matched by minimatch with braces off, and pattern features are refused

Changed in part on 2026-12-26 (#11001) for the `data_dir` of a config: a refusal for one of the five features there gives `unsupported-data-dir`, not `unsupported-pattern` ([ADR 0008](./0008-a-problem-carries-its-sentence-and-the-rule-of-a-split-name-is-public.md)).

Status: Accepted 2026-12-25 (backlog #10632).

Decision-makers: Ezz, on 2026-12-25, who chose the dependency over a port of fsspec's function ("Keep minimatch"). The zukhruf session of that day, on the features that are refused, from the measurement below.

A pattern of a card means what fsspec says it means, because `datasets` gives it to fsspec's `glob`. That function translates a pattern to a regular expression with `glob_translate` (`fsspec/utils.py:784-821`), a copy of CPython's. It has `*`, `?`, `[ab]`, `[!a]` and `**`. It has no braces: `{a,b}.parquet` is the name of one file.

A matcher that reads one pattern in another way gives other files than `datasets`, and nothing says so. That breaks the invariant of the package ([README](../../README.md)).

## Decision

The package matches a glob with `minimatch`, and refuses by name each pattern feature that `minimatch` reads in another way than fsspec.

1. A path with none of `*`, `?` and `[` is compared as text.
2. Any other pattern goes to `minimatch` with `nobrace`, `noext`, `dot`, `nonegate` and `nocomment`. So braces, `+( )`, a `!` at the start and a `#` at the start are text, as in fsspec.
3. Five features give `unsupported-pattern`:
   1. `[^x]`. In fsspec, `^` is a character of the class.
   2. `[[:class:]]`. In fsspec, the class ends at its first `]`.
   3. A backslash. In fsspec, it is a character and no escape.
   4. A `**` inside a part, such as `**.parquet`. fsspec raises for it (`fsspec/utils.py:812-815`).
   5. A negated class, `[!x]`. In fsspec it also matches a slash, so `a[!b]c` matches `a/c`.
4. The rules of `datasets` about hidden parts, `__` folders and skipped names are applied after the match. They count parts of the path and of the pattern (`data_files.py:164-256`), which no matcher does.

## Considered Options

- **A port of `fsspec.utils.glob_translate`**, about 70 lines upstream. It would give the answer of fsspec for every pattern and refuse only a `**` inside a part. The package would then own the code of a matcher and follow each change of fsspec. Ezz chose the maintained dependency on 2026-12-25. The price is the refusals above.
- **`minimatch` with only the first four features refused**, as the API on paper had it. The measurement found that `[!x]` also gives another answer with no error, so it is refused too.
- **`path.posix.matchesGlob` of Node.js**, which `@zukhruf/fs` uses. It always expands braces: `\{` is no escape, and `[{]a,b[}]` still expands (probed on 26.15.0). It also differs from fsspec on `+(a)`, `[^b]`, `[[:alpha:]]` and `**` inside a part.
- **`picomatch` 4.0.7.** With the same options as `minimatch`, `[!b]` does not match `a` (probed).

## The measurement

[`glob-translate.json`](../../src/testing/glob-translate.json) holds 256 answers of `fsspec.utils.glob_translate` for 72 patterns, recorded on 2026-12-25 from fsspec 2026.9.0, the version that `datasets` 5.2.0 calls. Each of the 256 entries is one pattern with one path, or one pattern that fsspec raises for. Without the first four features, 236 entries remain. `minimatch` 10.2.6 differed on 4 of them. `minimatch` 11.0.23, the version that the package takes, differs on 3:

| Pattern     | Path         | fsspec   | `minimatch` 10.2.6 | `minimatch` 11.0.23 | What the package does                                         |
| ----------- | ------------ | -------- | ------------------ | ------------------- | ------------------------------------------------------------- |
| `a[!b]c`    | `a/c`        | Match    | No match           | No match            | Refuses it: feature 5                                         |
| `?.parquet` | `😀.parquet` | Match    | No match           | Match               | Gives the answer of fsspec                                    |
| `d//*`      | `d/a`        | No match | Match              | Match               | It cannot occur: `parse` refuses a pattern with an empty part |
| `**/*`      | `d/`         | No match | Match              | Match               | It cannot occur: no file path ends with a slash               |

`minimatch` 10 counts UTF-16 units, and `minimatch` 11 counts characters, as fsspec does. So a `?` beside a path with an emoji is no refused feature, and the range `^11.0.23` keeps version 10 out.

With the five features refused, the 256 entries are 224 answers that agree, 30 refused entries and the 2 that cannot occur.

A second probe gave 60,000 random patterns to fsspec 2026.9.0 and to the matcher: 440,789 answers agree, 158,233 are refused and none differs.

## Consequences

- The package depends on `minimatch`.
- Some globs that `datasets` reads are refused here. The author writes the pattern another way, or names the files.
- A refused pattern gives a problem that names it, and the other configs still resolve. In `datasets`, a `**` inside a part in the first config stops every config of the card (recorded: `glob-any-depth-inside-a-part`; with a second config, probed).

## Confirmation

The matcher is written, in [`data-files-pattern.ts`](../../src/data-files-pattern.ts). [`data-files-pattern.test.ts`](../../src/data-files-pattern.test.ts) proves it on each entry of the recorded table: the answer is that of fsspec or a refusal, except for the 2 entries that cannot occur, which the test names. It also names each recorded pattern that is refused. The random patterns were a probe on 2026-12-25, and no test repeats them.

The resolver is written too, in [`dataset-files.ts`](../../src/dataset-files.ts), and [`dataset-files.test.ts`](../../src/dataset-files.test.ts) runs each of the 138 recorded folders, the cases below among them. The mutation run of 2026-12-25 made 193 breaks of the source. The tests caught 164 of them, and all 193 after sixteen more recorded folders and four more tests. The recorded cases of `datasets` 5.2.0 in [`datasets-5.2.0.json`](../../src/testing/datasets-5.2.0.json) show the meaning of fsspec from the card to the files:

- `braces-in-a-glob-are-text`, `parentheses-in-a-glob-are-text` and `glob-question-mark-beside-a-name-with-an-emoji`: the package gives the same files.
- `glob-class-negated-with-a-caret`, `glob-class-by-its-posix-name`, `glob-with-a-backslash` and `glob-class-negated`: `datasets` gives files, and the package gives `unsupported-pattern`.
