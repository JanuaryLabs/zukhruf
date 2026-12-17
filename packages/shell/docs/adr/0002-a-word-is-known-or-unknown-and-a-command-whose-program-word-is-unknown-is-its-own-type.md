# A word is known or unknown, and a command whose program word is unknown is its own type

Status: Accepted 2026-12-16 (backlog #6301). Amended 2026-12-17 by #8849: `Start` has no `home` field, so the test of `"$HOME"` below reads a start environment whose HOME is unknown ([ADR 0010](./0010-the-environment-gives-each-variable-as-set-unknown-or-maybe-unset.md), its amendment of 2026-12-17). The decision below keeps its first wording.

Decision-makers: Ezz, on 2026-12-16 ("Approve, build it"; D4 as proposed), on the change to callers (C5, C11). The researcher session shell-paper wrote the design from the leaders below.

`shell-lex.ts` gives each word of a call as `CallWord { node, text }`, where `text` is the value when the walk knows it and else the source as written (`shell-lex.ts:648`). A caller cannot tell `$TOOL` the variable from a program named `$TOOL`. Hosts test the text: subagents `readable.ts` refuses a program that matches `/^\$[\w{]/`, and agent-backlog puts a NUL sentinel into each expansion and tests `query.includes(UNKNOWN)` (`agent-searches.ts:187`, `:346`). Probe 2026-12-16: `$TOOL push` and `"$(which git)" status` reach the visitor as words `$TOOL` and `"$(which git)"`.

## Decision

- `Word = KnownWord | UnknownWord`, by `kind`. Only `KnownWord` has `value`.
- A simple command is `ProgramCommand` (`program: KnownWord`, `name`) or `UnknownProgramCommand` (`program: UnknownWord`). A guard that needs a known program narrows by `kind`; the compiler refuses `command.name` on the unknown kind.

## Considered Options

- **`value: string | null` on one word type** (today). The null is a second concept inside one type; each host re-tests it.
- **Throw for an unknown program word.** It is a fact of the line, not a failure: a counter skips it, a guard refuses it, a display shows it.

## Consequences

- C5: `call.words` becomes `program` and `args`.
- The `Script.word(node)` method gives the same union for a node that a host reads itself (shell-traps `trap(script)`).

## Confirmation

- mvdan/sh `Word.Lit()`: "the word "foo${bar}" will return """ (`syntax/nodes.go:651-657`).
- ShellCheck `getCommandName :: Token -> Maybe String` (`src/ShellCheck/ASTLib.hs:520`), `getLiteralString :: Token -> Maybe String` (`:320`).
- PowerShell `CommandAst.GetCommandName()`: "This command name may not be known statically, in which case null is returned" (learn.microsoft.com, System.Management.Automation.Language).
- Tests to write: `$TOOL push` yields `unknown-program`; `a=git; $a push` yields `program` with name `git`; `"$HOME"` with `home: null` is unknown.
