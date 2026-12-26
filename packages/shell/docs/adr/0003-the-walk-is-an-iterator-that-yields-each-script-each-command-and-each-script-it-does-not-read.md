# The walk is an iterator that yields each script, each command and each script it does not read

Status: Accepted 2026-12-16 (backlog #6301).

Decision-makers: Ezz, on 2026-12-16 ("Approve, build it"; D1 as proposed), on the change to callers (C1, C10), and on D5: "Refuse them", so each guard refuses an `UnwalkedScript`. The researcher session shell-paper wrote the design.

`walkCommands(command, variant, cwd, visit, onScript)` (`shell-lex.ts:766`) takes a visitor that returns a value to stop, and an `onScript` callback, and returns `Walk<T>` = `stopped` / `finished` / unreadable. Two of its silences let a command through a guard. Probe 2026-12-16: `eval "$x"` gives `finished` with no item for the eval text, and a `bash -c` nested 5 deep gives `finished` without its `git`, because `nested` returns at `NESTED_DEPTH = 4` (`shell-lex.ts:744`, `:1433`).

Amended on 2026-12-16 under D5 ("Refuse them"): the walk never passes over a command it cannot read in silence. Where it cannot know what runs, it yields an `UnwalkedScript` or an `UnknownProgramCommand`, never a wrong `ProgramCommand` and never nothing. The review of c1c309dc found eleven more silences, each probed against bash 5.3. `unknown-text` now also covers a shell's `-c` word, an unquoted heredoc or here-string fed to a shell, ssh's and watch's command, a runner's shell mode, `su -c` and `trap`'s action when they hold a value the walk does not know (this shell fills the value in before the other shell reads it, so a known value with `;` changes the script and is read as such), a file or a program's output fed to a shell or to ssh as its script (`curl x | bash`, `ssh host < s.sh`), and an `ssh -o` whose value is unknown. A third reason, `unknown-option`, covers an option that a wrapper's, `xargs`', `ssh`'s, `watch`'s, `su`'s or `docker`'s synopsis does not have: the walk cannot tell an option's value from the command after it, so it yields the wrapper as the program and then this item. A program word that a brace expansion, a pattern or an `IFS` the line sets would change is an `UnknownProgramCommand`; the walk does not read the machine's files (ADR 0004). The first item of the Decision below is kept as written; this paragraph widens it.

Amended on 2026-12-16 under D5, by backlog #8728: a call whose program word is an alias that was read before it (defined on an earlier line, or before the text of an `eval` around it) is walked twice, as written and with the alias in its place, the rule agent-plugin #8706 gave shell-lex. Whether the shell expands aliases the walk cannot know: bash does not unless `shopt -s expand_aliases` or `set -o posix` ran, and a shell snapshot that the session sources can run it where the line does not show it. Before this, the walk tracked `shopt` and `set -o posix` and yielded only one of the two, so a guard missed `git push` after `alias g="git push"` on the line before `g` when the snapshot turned aliases on. The walk no longer tracks either setting. An alias defined on the same line still counts for nothing on that line, which bash reads in full before it runs it. bash does not expand an alias again inside its own text, and a folder the two readings leave apart is unknown after the call.

Amended on 2026-12-17 by [ADR 0013](./0013-the-walk-is-async-so-npms-parser-loads-on-first-use.md) (#8849 part 5): the walk is an async iterator, read with `for await` and stopped with `break`, so that npm's option parser loads on the first `npx` or `npm exec` the walk reads.

Amended on 2026-12-18 under D5, by backlog #9275 (Ezz named the reason `unread-shell`): a shell whose language the walk does not read was a program and no more, so `csh -c 'git push'` gave `csh` and never `git push`, a silence D5 forbids. Such a shell now yields an `UnwalkedScript` with `reason: 'unread-shell'` (by: the shell) when it starts with any word after its name, since the walk reads none of their options and cannot tell `-c` text or a script file from `--version`, or with a script fed to its stdin (a pipe, a heredoc, a here-string, a file). With no word and nothing fed it reads the terminal, which is the user's, as a bare `bash` does, so it stays a program. Which names are shells comes from two sources, not a guess: the login shells of nixpkgs (a package with `passthru.shellPath` is a `types.shellPackage`, which NixOS writes to `/etc/shells`, `nixos/modules/config/shells-environment.nix`), less the restricted ones that run no script (`git-shell`, `scponly`, `nologin`), and the shells ShellCheck names (`Data.hs` `shellForExecutable`, `Parser.hs` `badShells`), less those the walk reads. Any other name is a program as any other, so an unknown program is not refused.

Amended on 2026-12-25 by #9293: neither source names `rbash`, `rksh` or `rzsh`, the names that start bash, ksh and zsh restricted (bash(1) and zsh(1), RESTRICTED SHELL; ksh(1), `rksh`), nor `hush`, BusyBox's second shell, so `rbash -c 'git push'` gave `rbash` and never `git push`. All four join the unread shells. A restricted shell runs its script, unlike `git-shell`, but refuses `cd` and each output redirection, `> /dev/null` too (bash 5.3 `redir.c`), so read as plain bash its commands would come back in folders they do not run in; a model of the mode has no use in 123,110 commands of agents' sessions, which hold no `rbash`, `bash -r` or `set -r`. `bash -r` and `set -r` turn the same mode on, and the walk still reads what follows them as plain bash. Accepted by Ezz on 2026-12-26: asked "may a guard refuse busybox sh and restricted-shell scripts it cannot read?", he chose "Go".

Amended on 2026-12-18 by [ADR 0016](./0016-a-script-says-where-its-text-comes-from.md) (agent-plugin #9311): each `Script` item carries `source: ScriptSource`, which says where its text came from (the line, a file, a startup file, or the script whose text holds it), so a guard can tell the command's own text from text a user wrote on disk.

## Decision

- `ShellLine.walk(start)` returns an `AsyncGenerator<Reached>` (amended 2026-12-17 by [ADR 0013](./0013-the-walk-is-async-so-npms-parser-loads-on-first-use.md): a `Generator<Reached>` before, read with `for…of`). `Reached = Script | ProgramCommand | UnknownProgramCommand | UnwalkedScript`.
- A `Script` item comes before the commands of that script, also for a script with no command (amended 2026-12-18 by [ADR 0016](./0016-a-script-says-where-its-text-comes-from.md): it carries `source: ScriptSource`).
- An `UnwalkedScript` item (`reason: 'depth' | 'unknown-text'`, `by`: the command that runs it) replaces each silence. (Amended 2026-12-16: `| 'unknown-option'`; 2026-12-18: `| 'unread-shell'`.)
- A `break` stops the walk; no later script is parsed.

## Considered Options

- **Keep the visitor and `Walk<T>`** (today). Two callbacks and a three-case result do what `for…of` and `break` do in the language.
- **sh-syntax's visitor shape `walk(node, { enter, exit })`.** It is the tree walk under this one; the items here are not tree nodes but facts the scope computes.
- **Two iterators, `scripts()` and `commands()`.** Each would walk the line again, and the scripts a walk finds depend on the scope (the folder and variables of `bash -c "$x"`).

## Consequences

- C1 and C10. Each guard refuses an unwalked script (D5, Ezz 2026-12-16: "Refuse them"); shell-guard today passes it.

## Confirmation

- Iterator (GoF). ECMAScript generators: `return()` runs on `break`.
- Tests to write: `eval "$x"` yields `unwalked` with `unknown-text`; the 5-deep `bash -c` yields `unwalked` with `depth`; `break` after the first item parses no nested script (count the parses with a probe of the runtime).
