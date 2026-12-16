# The wrapper table holds only programs whose synopsis runs the command after their options

Status: Accepted 2026-12-16 (backlog #6301).

Decision-makers: Ezz, on 2026-12-16, on D6: "Join the table", so `npx`, `pnpx`, `pnpm exec` and `bunx` are wrappers. The researcher session shell-paper wrote the design.

The places disagree on what a wrapper is. `shell-lex.ts` reads 13 from their man pages, each with its flags, valued options and operands (`:79-156`). shell-traps' `COMMAND_WRAPPERS` adds `npx`, `pnpm`, `yarn`, `bunx` and the shell keywords (`:659-684`). subagents adds `npx`, `pnpx` and `xargs` (`shell.ts:47-97`). ezzs-way adds `sudo`, `xargs` and keywords (`failures.ts:72`). housekeeping has `command`, `nohup`, `env`, `time` and keywords (`session.mjs:270`). ShellCheck has `busybox`, `builtin`, `command`, `run` (bats) and `exec` (`ASTLib.hs:554-562`).

Amended on 2026-12-16 by Ezz's ruling on D6 ("Join the table"): `npx`, `pnpx`, `pnpm exec` and `bunx` join the wrapper table. The walk reads each one with its own options, from npm-exec(1), pnpm's `pnpx` and `pnpm exec` docs and bun's `bunx` docs, and yields the package binary as the program word: `npx agent-backlog list` gives `agent-backlog`. `npm exec` is a wrapper too, read with the same options as `npx`: npm-exec(1) gives npx as the short form of `npm exec`, so the two are one piece of knowledge under D6 (`npm exec -- tsc -b` gives `tsc`; `npm exec -c '<cmd>'` runs a script, as `npx -c` does). `yarn` stays a host word. The last item of the Decision below, the first Considered Option and the Consequences are kept as written; this paragraph overrides them where they disagree.

Amended again on 2026-12-16 by the review of c1c309dc (finding 11), under this ADR's own rule: `setsid`, `stdbuf`, `flock`, `ionice`, `chroot`, `doas` and `script` join the table, each with the options of its man page (util-linux, GNU coreutils, OpenBSD doas(1), BSD script(1)), because each one's synopsis runs the command after its options and operands. `flock FILE -c '<cmd>'` and `script -c '<cmd>'` run a script in sh, as `npx -c` does, and `chroot NEWROOT <cmd>` starts the command in the new root. `su` is no wrapper (its words after the user go to the user's shell), but `su USER -c '<cmd>'` is read as a script for sh, one shell deeper. An option that says no command follows makes the wrapper the program (`sudo -e`, `sudo -l`, `command -v`, `ionice -p`, `doas -s`). The tables of `nice` (`-N`, `--adjustment`), `env` (`--debug`, `--argv0`, the signal options), `time` (GNU `-f`, `--output`), `sudo` (`-B`, `-N`, `-r`, `-t`, their long forms), npm's config options before the command (`--silent`, `--registry`…), GNU `xargs` (`-i`, `-l`, `-e` take a value only in their own word) and `docker run`/`exec` (`docker run --help`, Docker 28) are filled from their man pages; an option still not in a table makes an `UnwalkedScript` with `reason: 'unknown-option'` (ADR 0003, D5). The Decision's first item is widened by this paragraph.

Amended a third time on 2026-12-16 by #8749 (1f9a849c): `npm exec` and `npx` are one piece of knowledge except for `-p`. npm's nopt reads `-p` as `--parseable` for `npm exec`, so `npm exec -y -p pkg -- cmd` runs `pkg`, while `npx -p pkg -- cmd` reads `-p` as `--package` and runs `cmd`, as npm 12 does. The walk keeps one option table for both and reads `-p` by the program that was called.

## Decision

- The table holds the wrappers of `shell-lex.ts`: `command`, `builtin`, `noglob`, `nocorrect`, `exec`, `time`, `timeout`, `gtimeout`, `nice`, `env`, `caffeinate`, `nohup`, `sudo`. Each keeps its synopsis.
- `find -exec`, `xargs`, `ssh`, `docker run|exec` and `watch` start a command of their own; the walk yields it as a simple command.
- Shell keywords (`if`, `then`, `do`, `!`, `{`) are not words: the parser makes them nodes.
- The table is not exported and takes no host entries (the zero-consumer test: no host needs another wrapper today).
- `npx`, `pnpx`, `pnpm exec`, `yarn`, `bunx` stay host words, unless Ezz rules otherwise (D6).

## Considered Options

- **Add the package runners.** They run a package's binary, not the next word as a program: `npx -p pkg cmd`, `npx cmd` that installs `cmd`. Their grammar is npm's, as git's `-C` is git's.
- **A table that hosts extend.** A host's extra wrapper changes what every host sees (Stable Dependencies).

## Consequences

- shell-traps keeps its runner list for its nx checks; agent-backlog's count of `npx agent-backlog` changes (README, "Who uses it").

## Confirmation

- `shell-lex.ts:79-156` (synopses from the macOS and GNU man pages, #6252); probe 2026-12-16: `sudo -u root sed -i s/a/b/ f` gives the program `sed`.
- ShellCheck `getCommandNameAndToken` (`src/ShellCheck/ASTLib.hs:537-562`).
