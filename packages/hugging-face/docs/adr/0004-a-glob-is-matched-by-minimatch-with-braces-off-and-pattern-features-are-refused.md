# A glob is matched by minimatch with braces off, and pattern features are refused

Status: Accepted 2026-12-25 (backlog #10632).

Decision-makers: Ezz, on 2026-12-25, who chose the dependency over a port of fsspec's function ("Keep minimatch"). The zukhruf session of that day, on the features that are refused, from the measurement below.

A pattern of a card means what fsspec says it means, because `datasets` gives it to fsspec's `glob`. That function translates a pattern to a regular expression with `glob_translate` (`fsspec/utils.py:784-821`), a copy of CPython's. It has `*`, `?`, `[ab]`, `[!a]` and `**`. It has no braces: `{a,b}.parquet` is the name of one file.

A matcher that reads one pattern in another way gives other files than `datasets`, and nothing says so. That breaks the invariant of the package ([README](../../README.md)).

## Decision

The package matches a glob with `minimatch`, and refuses by name each pattern feature that `minimatch` reads in another way than fsspec.

1. A path with none of `*`, `?` and `[` is compared as text.
2. Any other pattern goes to `minimatch` with `nobrace`, `noext`, `dot`, `nonegate` and `nocomment`. So braces, `+( )`, a `!` at the start and a `#` at the start are text, as in fsspec.
3. Six features give `unsupported-pattern`:
   1. `[^x]`. In fsspec, `^` is a character of the class.
   2. `[[:class:]]`. In fsspec, the class ends at its first `]`.
   3. A backslash. In fsspec, it is a character and no escape.
   4. A `**` inside a part, such as `**.parquet`. fsspec raises for it (`fsspec/utils.py:812-815`).
   5. A negated class, `[!x]`. In fsspec it also matches a slash, so `a[!b]c` matches `a/c`.
   6. A `?`, when one of the listed paths has a character outside the Basic Multilingual Plane, such as an emoji. `minimatch` counts UTF-16 units, and fsspec counts characters.
4. The rules of `datasets` about hidden parts, `__` folders and skipped names are applied after the match. They count parts of the path and of the pattern (`data_files.py:164-256`), which no matcher does.

## Considered Options

- **A port of `fsspec.utils.glob_translate`**, about 70 lines upstream. It would give the answer of fsspec for every pattern and refuse only a `**` inside a part. The package would then own the code of a matcher and follow each change of fsspec. Ezz chose the maintained dependency on 2026-12-25. The price is the refusals above.
- **`minimatch` with only the first four features refused**, as the API on paper had it. The measurement found two more features that give another answer with no error, so they are refused too.
- **`path.posix.matchesGlob` of Node.js**, which `@zukhruf/fs` uses. It always expands braces: `\{` is no escape, and `[{]a,b[}]` still expands (probed on 26.15.0). It also differs from fsspec on `+(a)`, `[^b]`, `[[:alpha:]]` and `**` inside a part.
- **`picomatch` 4.0.7.** With the same options as `minimatch`, `[!b]` does not match `a` (probed).

## The measurement

[`glob-translate.json`](../../src/testing/glob-translate.json) holds 256 answers of `fsspec.utils.glob_translate` for 72 patterns, recorded on 2026-12-25 from fsspec 2026.9.0, the version that `datasets` 5.2.0 calls. Without the first four features, 236 answers remain. `minimatch` 10.2.6 differs on 4 of them:

| Pattern     | Path         | fsspec   | `minimatch` 10.2.6 | What the package does                                         |
| ----------- | ------------ | -------- | ------------------ | ------------------------------------------------------------- |
| `a[!b]c`    | `a/c`        | Match    | No match           | Refuses it: feature 5                                         |
| `?.parquet` | `😀.parquet` | Match    | No match           | Refuses it: feature 6                                         |
| `d//*`      | `d/a`        | No match | Match              | It cannot occur: `parse` refuses a pattern with an empty part |
| `**/*`      | `d/`         | No match | Match              | It cannot occur: no file path ends with a slash               |

## Consequences

- The package depends on `minimatch`.
- Some globs that `datasets` reads are refused here. The author writes the pattern another way, or names the files.
- One listed path with an emoji makes each pattern with a `?` a refusal, also when the pattern is about other files.
- A refused pattern gives a problem that names it, and the other configs still resolve. In `datasets`, a `**` inside a part in the first config stops every config of the card (recorded: `glob-any-depth-inside-a-part`; with a second config, probed).

## Confirmation

The matcher is not written yet, so no test confirms it. The package will take `minimatch` 11, the newest version, which was not run. Step 3a of the plan, which writes the matcher, proves on the recorded table that `minimatch` 11 agrees with fsspec on every answer that the refusals leave. An answer where it does not agree becomes one more refusal.

The recorded cases of `datasets` 5.2.0 in [`datasets-5.2.0.json`](../../src/testing/datasets-5.2.0.json) show the meaning of fsspec from the card to the files:

- `braces-in-a-glob-are-text` and `parentheses-in-a-glob-are-text`: the package must give the same files.
- `glob-class-negated-with-a-caret`, `glob-class-by-its-posix-name`, `glob-with-a-backslash` and `glob-class-negated`: `datasets` gives files, and the package gives `unsupported-pattern`.
