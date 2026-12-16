# The wrapper table holds only programs whose synopsis runs the command after their options

Status: Proposed 2026-12-16 (backlog #6301).

Decision-makers: the researcher session shell-paper. Ezz rules on `npx` (decision D6).

The places disagree on what a wrapper is. `shell-lex.ts` reads 13 from their man pages, each with its flags, valued options and operands (`:79-156`). shell-traps' `COMMAND_WRAPPERS` adds `npx`, `pnpm`, `yarn`, `bunx` and the shell keywords (`:659-684`). subagents adds `npx`, `pnpx` and `xargs` (`shell.ts:47-97`). ezzs-way adds `sudo`, `xargs` and keywords (`failures.ts:72`). housekeeping has `command`, `nohup`, `env`, `time` and keywords (`session.mjs:270`). ShellCheck has `busybox`, `builtin`, `command`, `run` (bats) and `exec` (`ASTLib.hs:554-562`).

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
