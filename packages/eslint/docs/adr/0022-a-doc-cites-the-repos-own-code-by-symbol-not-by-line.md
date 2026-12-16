# A doc cites the repo's own code by symbol, not by line

Status: Accepted 2026-12-16 (capricious backlog #8153).

Decision-makers: Ezz, on the home of the check (2026-12-16: a rule of `@zukhruf/eslint` with its own Markdown config) and on what it skips (ADRs are dated records whose text is kept as written). The zukhruf session of 2026-12-16 that built the rule, from the measurements below, on what the rule matches.

A doc that cites a file of its own repo as `src/score.ts:42` points at another line after the next edit of that file, and nothing fails. In capricious such citations needed three fix passes. A citation by symbol (the function, class or type, and its file) stays true until the symbol is renamed, and a rename shows up in a search.

On 2026-12-16 a script with the rule's matching counted these hits in the tracked Markdown of three repos, without the api-extractor reports:

| Repo       | Hits | Outside `docs/adr` |
| ---------- | ---: | -----------------: |
| zukhruf    |  188 |                  9 |
| deepagents |  176 |                175 |
| capricious |  117 |                    |

Later that day the rule, linting each repo through `zukhruf/markdown`, reported the hits outside `docs/adr` that the script counts: 9 in zukhruf and 175 in deepagents. capricious had fixed its docs by then: 9 hits, each in an ADR, and 0 reports.

An independent judge read a sample of 30 hits before the bare-name rule below: 27 were citations of the repo's own code by line. Of the 3 false hits, 2 were a bare file name of another tool that the repo also has, such as `score.ts` (2 tracked files) and `evaluate.py` (14). With the bare-name rule, 1 false hit of the 30 remains.

## Decision

`zukhruf/no-line-citation` is a check under its own key in a new concept config, `zukhruf/markdown`, at `error`. The config parses `**/*.md` with the `markdown/gfm` language of `@eslint/markdown`, the official Markdown language of ESLint, and skips `**/etc/*.api.md` (api-extractor writes it) and `**/docs/adr/**` (an ADR is a record; a changed decision gets a status paragraph, not an edit of its text).

The rule reads each text node and each inline code node. It reports a token `<path>.<ext>:<line>`, with an optional `-<line>` or `:<column>`, whose extension is one of a source file, when the path names a file that the repo tracks. It lists the tracked files with `git ls-files`, once for each repo root, which `git rev-parse --show-toplevel` finds from the folder of the doc:

- A path with a `/` names a tracked file when a tracked file equals it or ends with `/<path>`.
- A bare file name names a tracked file only when exactly one tracked file has that name.

A path that no tracked file has is not reported: a file of an upstream package, or of another repo. A doc outside a git repo gets no report.

The config is opt-in. No preset that a host gets by default turns it on, and this workspace's own config does not extend it yet: a repo adopts it once its hits are fixed.

## Considered Options

- **Report each `<file>.<ext>:<line>` token, tracked or not.** Many hits then cite code that the repo does not hold, such as a line of ESLint or of pytrec_eval, which only a version pin keeps true. The message, which asks for the symbol of the repo's own code, is false for them. This option was not selected.
- **A bare file name counts when any tracked file has it.** In the judge's sample this kept 2 more false hits: the name of a file of another tool that the repo also has, more than once. This option was not selected.
- **An exemption for a citation pinned to a version or a commit.** Such a path rarely names a tracked file, so the rule already passes it; an exemption would be a second rule for the same case. This option was not selected.
- **A rule of `markdownlint` or `remark-lint`.** Neither runs inside ESLint, so a repo would need a second linter and a second config, and the check would not get its own key under the package ([ADR 0001](./0001-one-key-per-check.md)). This option was not selected.
- **Turn the config on in this workspace in the same change.** Its lint would fail until the 9 citations outside the ADRs are fixed, and each repo adopts the config in a change of its own. This option was not selected.

## Consequences

- A host that extends `zukhruf/markdown` registers `@eslint/markdown` under the plugin name `markdown`, the name its README uses. A host that registers its own copy of the plugin under that name must use the same instance (one version that npm dedupes), or ESLint refuses to redefine the plugin.
- The rule starts `git rev-parse` once for each folder of a doc and `git ls-files` once for each repo, so a lint without git on the `PATH` fails rather than passing in silence.
- A citation by line of a file of another repo that the linted repo also holds under the same path is reported, though it may be true.

## Confirmation

- `src/markdown/no-line-citation.test.ts` lints fixture repos through `zukhruf/markdown`. It proves the reported citations (a path with a folder, a bare name of one tracked file), the citations that pass (a bare name of two tracked files, a path of no tracked file, a citation without a line, a doc outside a git repo), and the skipped api-extractor reports and ADRs. The seven tests passed on 2026-12-16.
