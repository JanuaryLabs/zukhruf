# shell is a zukhruf package that walks the mvdan/sh tree into simple commands

Status: Accepted 2026-12-16 (backlog #6301, #8104).

Decision-makers: Ezz, on 2026-12-16 ("Approve, build it", the API of this paper accepted with D1-D8): the walker becomes a new public package `@zukhruf/shell` on `sh-syntax`, and quoting is npm `shlex`. Earlier: Ezz, on 2026-12-07 (#7492): "use properly maintained packages and let us not roll our own if we can", which chose mvdan/sh through `sh-syntax`.

Seven places in two repos read a command line for the same knowledge, how bash runs it (the cross-repo package survey of 2026-12-16, its K1): agent-plugin `coding/shell-guard/shell-lex.ts` (`walkCommands`, the most complete, its wrapper synopses from the man pages), `shell-traps.ts` (`COMMAND_WRAPPERS`, `programWords`), `coding/subagents/src/shell.ts` (`simpleCommands` on shell-quote), `skills/housekeeping/scripts/lib/session.mjs` (a hand lexer), `coding/ezzs-way-of-coding/rules/failures.ts` and `rules/shell.ts` (regex), and agent-backlog `apps/eval/src/build/agent-searches.ts` with its copy `apps/sqlite-bench/src/weights.ts` (#8104). Strike 3 or more. agent-backlog cannot import a module of the agent-plugin plugin, so the home is zukhruf.

## Decision

- `@zukhruf/shell` holds the walk of `shell-lex.ts` with its dependency closure: the wrapper table, the scope, the nested-script readers, the word values and the parser runtime.
- It depends on `sh-syntax` for the parse, the node types and `walk`. It re-exports no symbol of `sh-syntax` (zukhruf ADR 0001 rule 6); a consumer that reads nodes imports their types from `sh-syntax`.
- The name follows mvdan/sh's packages: `syntax` parses, `expand` expands, `shell` gives the high-level helpers, `interp` runs.
- Public from the first release.

## Considered Options

- **Keep it in agent-plugin.** agent-backlog, a second repo, cannot import it.
- **`@zukhruf/process`.** Its one concept is starting a process from argv (`packages/process/package.json:4`); reading shell text is a second concept (ADR 0001 rule 1), and it would take a 4.4 MB WebAssembly dependency.
- **`@deepagents/sandbox`.** Its readers must use just-bash, the shell that runs their commands (K2), and the dependency would point from a guard to an agent runtime.
- **Adopt an npm package.** None has a wrapper table or a scope (README, "Why not an npm package").
- **The name `@zukhruf/shlex`.** npm `shlex` is the quoting package that the hosts adopt; two packages of one name confuse.

## Consequences

- The 7 places move onto it; `shell-lex.ts` and the agent-backlog copy are deleted; ledger C8 and #8104 close.
- Each move changes that host's verdicts. #6301 asks for a replay of each host's past commands before and after.
- git's option grammar (3 copies in agent-plugin, K3) is not in this package. It is a strike-3 item of its own.

## Confirmation

- Probe 2026-12-16: sh-syntax 0.8.7 alone gives the program words `env`, `bash`, `tee`, `eval` for the brief's line; `shell-lex.ts` `walkCommands` gives `git`, `bash`, `rm` (depth 1), `tee`, `eval`, `git push` (probed 2026-12-16).
- mvdan/sh packages: `syntax.Walk` (`syntax/walk.go:17`), `expand.Literal` (`expand/expand.go:289`), `shell.Expand`/`shell.Fields` (`shell/expand.go:26`, `:52`), `interp.ExecHandlerFunc` (`interp/handler.go:145`).
