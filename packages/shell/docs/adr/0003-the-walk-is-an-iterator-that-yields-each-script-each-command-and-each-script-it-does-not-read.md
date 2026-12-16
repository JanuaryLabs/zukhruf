# The walk is an iterator that yields each script, each command and each script it does not read

Status: Proposed 2026-12-16 (backlog #6301).

Decision-makers: the researcher session shell-paper. Ezz rules on the change to callers (C1, C10).

`walkCommands(command, variant, cwd, visit, onScript)` (`shell-lex.ts:766`) takes a visitor that returns a value to stop, and an `onScript` callback, and returns `Walk<T>` = `stopped` / `finished` / unreadable. Two of its silences let a command through a guard. Probe 2026-12-16: `eval "$x"` gives `finished` with no item for the eval text, and a `bash -c` nested 5 deep gives `finished` without its `git`, because `nested` returns at `NESTED_DEPTH = 4` (`shell-lex.ts:744`, `:1433`).

## Decision

- `ShellLine.walk(start)` returns a `Generator<Reached>`. `Reached = Script | ProgramCommand | UnknownProgramCommand | UnwalkedScript`.
- A `Script` item comes before the commands of that script, also for a script with no command.
- An `UnwalkedScript` item (`reason: 'depth' | 'unknown-text'`, `by`: the command that runs it) replaces each silence.
- A `break` stops the walk; no later script is parsed.

## Considered Options

- **Keep the visitor and `Walk<T>`** (today). Two callbacks and a three-case result do what `for…of` and `break` do in the language.
- **sh-syntax's visitor shape `walk(node, { enter, exit })`.** It is the tree walk under this one; the items here are not tree nodes but facts the scope computes.
- **Two iterators, `scripts()` and `commands()`.** Each would walk the line again, and the scripts a walk finds depend on the scope (the folder and variables of `bash -c "$x"`).

## Consequences

- C1 and C10. A guard decides what an unwalked script means; shell-guard today passes it.

## Confirmation

- Iterator (GoF). ECMAScript generators: `return()` runs on `break`.
- Tests to write: `eval "$x"` yields `unwalked` with `unknown-text`; the 5-deep `bash -c` yields `unwalked` with `depth`; `break` after the first item parses no nested script (count the parses with a probe of the runtime).
