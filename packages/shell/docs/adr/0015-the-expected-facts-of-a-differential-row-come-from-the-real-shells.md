# The expected facts of a differential row come from the real shells

- Status: accepted
- Date: 2026-12-18
- Item: #9189

## Context

The rows of `shell-line.test.ts` hold expected values that the implementer wrote. A green gate proved that the walk agreed with its author, not with bash: five reviews against real bash then found 51 confirmed defects after green gates (#9189). The only oracle against the shells lived in scratch folders.

mvdan/sh confirms its interpreter's cases against bash in its own tests: `TestRunnerRunConfirm` (`interp/interp_test.go`, master 6937e63) runs each case of `TestRunnerRun` through bash in a `t.TempDir()` and compares the output with the hand-written `want`; a case that diverges carries `#IGNORE reason`, `#JUSTERR` or `#SKIP reason`, and a marked case that now matches fails ("remove #IGNORE"). It skips where bash 5.3 is missing (`testenv.HasBash53`), on macOS and on Windows, and `REQUIRE_SHELLS=1` turns a skip into a failure (`internal/testenv/testenv.go`, `SkipExternal`).

## Decision

A differential row gives only its line and its start (exported variables, folders, programs that fail, the variables to report). `src/testing/real-shells.ts` runs the line in real bash 5.3, zsh 5.9 and dash, and gives each program the shell started: its name, its words, its folder and the row's variables. These are the guard's facts, and no others (the consumer's contract). `unexplained` gives the programs that no simple command of the walk explains: each fact the walk knows equals the shell's, and a fact it does not know (an unknown word, program, folder, a maybe-unset variable) passes against any value. A script the walk does not read, or a command that may be shadowed, may run any program, so it explains every program. A wrapper the shell started is matched by its name alone, because the words the walk gives a wrapper are those it read.

The mechanism is a temporary folder tree with a stub on PATH for each name of the line, not a sandbox. A stub is a Node script that records one JSON line and runs nothing; a nested bash, zsh, dash or sh and `env` are the real ones. The shell starts in `/start` of the tree with PATH, HOME, TMPDIR and the row's variables and nothing else, and every path under the tree reads as from `/`, so the walk starts in `/start` with HOME `/home/me` and TMPDIR `/tmp`.

A stub cannot show what a wrapper starts, so a row may name wrappers that run for real, each with the owner whose build the walk's grammar reads (`REAL_OWNERS`): timeout, gtimeout, nohup, nice and stdbuf of GNU coreutils, setsid of util-linux, xargs and find of GNU findutils, watch of procps-ng, time of GNU Time, and npm and npx of npm 12. `findPrograms` finds each on PATH and reads the first line of its `--version`; a program not installed, or from another owner (the BSD builds of macOS, Ubuntu 26.04's uutils coreutils), is missing with the reason, and its row skips as a missing shell does; a name a platform never ships (`gtimeout`, Homebrew's on macOS) is elsewhere, and its row skips on other platforms even under `REQUIRE_SHELLS`. A real program's shim records its start as a stub does, then starts the real program in its place (`process.execve`), so what it starts is a stub again. watch runs its command until it is killed, so its shim starts it detached with `TERM=dumb` (ncurses refuses no TERM) and ends its process group once the first program it started records its start, or after 10 s. procps-ng 4.0.6 on NixOS stops by itself after one run with stdin at EOF, but Ubuntu 26.04's watch ran on for 300 s in CI 50305182749, so the bound stays. npm runs offline in a project in `/start`: a package.json, a local bin for each stub (npm exec runs a local bin without the registry), and a user config in `/home/me/.npmrc` with `offline=true`, its cache in the tree, the registry `http://127.0.0.1:9/`, and no update check or log file.

sudo, su, ssh, doas and chroot stay stubs: each runs its command as another user, in another root or on another host, which a test must not do. Their oracle is the walk's grammar against the owner's source, the drift check of the grammars (#9189 step 8).

We take mvdan/sh's model where it fits: a temporary folder per case, a skip with a reason where a shell is missing or at another version, and `REQUIRE_SHELLS=1` for a machine that must run all three, which also fails a row whose real wrapper is missing or of another owner. We drop its hand-written `want`: the shells give the expected facts.

## Measurement

- bwrap, which the scratch pair harness used, starts a run in 3.6 ms against 1.4 ms without it on the devbox, and refuses a write outside its tree. It is not on the devbox's PATH (only in the Nix store) and has no macOS build, and GitHub's Ubuntu runner was not measured (its image ships no bwrap, and Ubuntu 24.04 may restrict unprivileged user namespaces), so it would make the oracle a Linux-only tool. The stub tree needs no privilege on any of them.
- zsh reads `/etc/zshenv` even with `-f`, and NixOS's sets PATH, so a name of the line would reach a real program. `findShell` runs each shell with a PATH of its own first, and a shell whose startup changes it is missing, with the reason.
- @zukhruf/process starts a program through `/usr/bin/env`, which NixOS's envfs resolves on the program's PATH: a stub named env stood in for it. The tree's env is the real one.
- Over the 51 findings: 46 have a line; at the commit before their fix the oracle flags 13, and all 46 pass at HEAD. Of the other 33: 11 lived only in the reviewed uncommitted change, 2 are precision losses the walk reports as unknown, and 20 need the program's own behaviour (npm, sudo, su, ssh, watch, timeout), which a stub does not have. 5 have no line (a timing, a gate report, an API reader, the grammar script).
- With the real wrappers, the oracle flags 6 of those 20 at the commit before their fix (4 of npm and npx, watch -x, timeout 1e1), and all 20 pass at HEAD. 4 run for real and pass there too: the old walk yields an unwalked item (`npx $x`), the row's start cannot hold the file (`--script-shell=./evil`) or the workspace (`cd ws/a/deep && npx tsc`) the finding needs, or the finding needs the walk not to know a value the shell has (`npm $sub`). 9 are of sudo, su, ssh and chroot, which stay stubs, and 1 needs a real `cat`.
- npm 12.2.3 runs a local bin with no registry under `offline=true`; a name with no local bin stops with ENOTCACHED. Under strace, the 46 lines of the findings and the lines that run each real program, with their real programs (75 runs), opened no file for writing, made no folder and linked nothing outside its tree, and connected to no socket but nscd's: npm turns on Node's compile cache, which wrote to `/tmp` until TMPDIR was in the tree, and `findPrograms` runs `npm --version` with `NODE_DISABLE_COMPILE_CACHE=1`.
- The real wrappers found two unsound facts of the walk at HEAD: `printf 'a b' | xargs git push` runs `git push a b`, and the walk yields `git push`; `find . -exec git push {} \;` runs `git push .`, and the walk yields `git push {}`.

## Consequences

- A row needs no expected value, and a walk that misreads a line fails its own gate.
- Only programs reached through PATH are seen: a builtin, an absolute program path and what a stub wrapper (sudo, su, ssh, doas, chroot, or a wrapper the row does not name as real) would start are not. A row that names an absolute program path or redirects outside the tree runs it for real; the rows are reviewed test data, as mvdan/sh's cases are.
- A real program sees the shell's environment, and watch's command TERM=dumb too. npm's run-script puts the `node_modules/.bin` of each folder from `/start` up to the real root on PATH, outside the tree too, behind `/start`'s, which holds a stub for every name of the line.
- The oracle proves that the walk is sound for the programs the shell started; a command the walk yields that the shell never starts passes.
