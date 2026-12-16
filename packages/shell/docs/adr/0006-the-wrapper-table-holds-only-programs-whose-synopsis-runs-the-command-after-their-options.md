# The wrapper table holds only programs whose synopsis runs the command after their options

Status: Accepted 2026-12-16 (backlog #6301).

Decision-makers: Ezz, on 2026-12-16, on D6: "Join the table", so `npx`, `pnpx`, `pnpm exec` and `bunx` are wrappers. The researcher session shell-paper wrote the design.

The places disagree on what a wrapper is. `shell-lex.ts` reads 13 from their man pages, each with its flags, valued options and operands (`:79-156`). shell-traps' `COMMAND_WRAPPERS` adds `npx`, `pnpm`, `yarn`, `bunx` and the shell keywords (`:659-684`). subagents adds `npx`, `pnpx` and `xargs` (`shell.ts:47-97`). ezzs-way adds `sudo`, `xargs` and keywords (`failures.ts:72`). housekeeping has `command`, `nohup`, `env`, `time` and keywords (`session.mjs:270`). ShellCheck has `busybox`, `builtin`, `command`, `run` (bats) and `exec` (`ASTLib.hs:554-562`).

Amended on 2026-12-16 by Ezz's ruling on D6 ("Join the table"): `npx`, `pnpx`, `pnpm exec` and `bunx` join the wrapper table. The walk reads each one with its own options, from npm-exec(1), pnpm's `pnpx` and `pnpm exec` docs and bun's `bunx` docs, and yields the package binary as the program word: `npx agent-backlog list` gives `agent-backlog`. `npm exec` is a wrapper too, read with the same options as `npx`: npm-exec(1) gives npx as the short form of `npm exec`, so the two are one piece of knowledge under D6 (`npm exec -- tsc -b` gives `tsc`; `npm exec -c '<cmd>'` runs a script, as `npx -c` does). `yarn` stays a host word. The last item of the Decision below, the first Considered Option and the Consequences are kept as written; this paragraph overrides them where they disagree.

Amended again on 2026-12-16 by the review of c1c309dc (finding 11), under this ADR's own rule: `setsid`, `stdbuf`, `flock`, `ionice`, `chroot`, `doas` and `script` join the table, each with the options of its man page (util-linux, GNU coreutils, OpenBSD doas(1), BSD script(1)), because each one's synopsis runs the command after its options and operands. `flock FILE -c '<cmd>'` and `script -c '<cmd>'` run a script in sh, as `npx -c` does, and `chroot NEWROOT <cmd>` starts the command in the new root. `su` is no wrapper (its words after the user go to the user's shell), but `su USER -c '<cmd>'` is read as a script for sh, one shell deeper. An option that says no command follows makes the wrapper the program (`sudo -e`, `sudo -l`, `command -v`, `ionice -p`, `doas -s`). The tables of `nice` (`-N`, `--adjustment`), `env` (`--debug`, `--argv0`, the signal options), `time` (GNU `-f`, `--output`), `sudo` (`-B`, `-N`, `-r`, `-t`, their long forms), npm's config options before the command (`--silent`, `--registry`…), GNU `xargs` (`-i`, `-l`, `-e` take a value only in their own word) and `docker run`/`exec` (`docker run --help`, Docker 28) are filled from their man pages; an option still not in a table makes an `UnwalkedScript` with `reason: 'unknown-option'` (ADR 0003, D5). The Decision's first item is widened by this paragraph.

Amended a third time on 2026-12-16 by #8749 (1f9a849c): `npm exec` and `npx` are one piece of knowledge except for `-p`. npm's nopt reads `-p` as `--parseable` for `npm exec`, so `npm exec -y -p pkg -- cmd` runs `pkg`, while `npx -p pkg -- cmd` reads `-p` as `--package` and runs `cmd`, as npm 12 does. The walk keeps one option table for both and reads `-p` by the program that was called.

Amended a fourth time on 2026-12-16 by Ezz's decision A1 of the walk redesign (#8781, #8770 item 4): npm's options are read by npm's own parser, not by a table. The walk depends on `nopt` and `@npmcli/config` and reads the words as npm 12 does: `nopt(types, shorthands, argv)` over `@npmcli/config`'s definitions and shorthands (`getTypesFromDefinitions`), after npx's own pass of `bin/npx-cli.js`, which is copied (`src/npm-exec.ts`, [the ledger](../copied-from-npm.md)). The hand tables of npm's keys and the reader that imitated nopt are deleted, so a new npm option is known when npm knows it. What npm runs follows from that parse:

- The command gets the words nopt leaves: an option of npm after the command is npm's, and so is a `--`, which npm drops. `npm exec nx run a -- --flag` runs `nx run a --flag`, and `npm exec git -- push` runs `git push`. The walk gives the command those words, in npm's order; the wrapper `npm` gets the rest of its words.
- npm runs nothing, in npm 11 and in npm 12, for another subcommand (`npm ex git push`), `--help`, `--usage`, `--version` and `--versions`, and `--call` with a command, a usage error in npm's `exec.js` (`npm exec tsc -c 'git push'`). npm is then the program, with no item after it.
- The walk cannot know which npm runs (decision zukhruf-66, 2026-12-16), so what npm 12 refuses and npm 11 runs is `unknown-option`: a key npm does not know (npm 12 throws `EUNKNOWNCONFIG`; npm 11.21.3 warns `Unknown cli config` and runs `npx --no tsc --noEmit`), an abbreviated key (npm 11 expands `--regist` to `--registry`) and a shorthand of two letters after one `-` (`-ws`, `-dd`; npm 11 warns and runs). So is a value nopt or npx's pass splits off an option and leaves as the command (`npm exec --json=git push` and `npx -y=git push` run `git push`), a word of unknown value that npm reads before its options end, other than the command (`npm $sub git push`, `npm exec git push $y --force`: it may be `exec`, `--` or an option), and `--script-shell` (npx `--shell`), the program npm runs the command with (`<shell> -c "'tsc' a"`). An option of npm whose name holds an expansion (`npx -$x tsc`) is `unknown-option` too.
- npm reads its options in every word before its `--`, so a word the shell splits anywhere in them makes the walk read the command again as its fields (`x='--yes git'; npx $x push` runs `git push`).
- With no command and no `--call`, npm runs its script shell, which reads its script from stdin (`printf 'git push\n' | npx` runs `git push`): the walk reads stdin as it does for `sh`.
- npm reads its config from its environment too (`npm_config_*`, in any case): where `npm_config_script_shell` may be set the command is `unknown-option`, and where `npm_config_call` may be set npm with no command runs a script the walk does not know (`unknown-text`).
- npm runs the command, or the `--call` script, in the workspace that holds the folder it starts in (`ignoreImplicitWorkspace` is false for exec), or in one that `--workspace`, `--workspaces`, the environment or an `.npmrc` names. The walk reads no file, so that folder is null.
- What an `.npmrc` sets (`call`, `script-shell`) the walk cannot see: it reads the line, not the files beside it.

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
