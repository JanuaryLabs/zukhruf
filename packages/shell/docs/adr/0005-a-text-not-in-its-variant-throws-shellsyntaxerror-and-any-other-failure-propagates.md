# A text not in its variant throws ShellSyntaxError, and any other failure propagates

Status: Accepted 2026-12-16 (backlog #6301).

Decision-makers: Ezz, on 2026-12-16 ("Approve, build it"; D2 as proposed), on the change to callers (C2). The researcher session shell-paper wrote the design.

`parseCommand` returns `UnreadableCommand` with `cause: 'syntax' | 'failure'` (`shell-lex.ts:367-409`). sh-syntax throws a `ParseError`, or a `ShSyntaxError` with `ErrorCode.Language` for a feature of another language; a crash of its Go runtime throws a plain error or a `RangeError`. The callers differ in their next step only on syntax: shell-traps asks whether bash text is zsh syntax (`shell-traps.ts:1738-1747`); agent-backlog skips a line shell-quote cannot read and throws on anything else (`agent-searches.ts:305-313`); block-git-mutation fails closed on any throw.

## Decision

- `ShellSyntaxError` (own class) for a text, or a nested script, that is not in its variant: `text`, `variant`, `line`, `column` (from 1).
- Any other error propagates unchanged. The package drops its Go runtime first, so the next parse starts a new one (`shell-lex.ts:411-434`).
- No error class for an unknown program word ([ADR 0002](./0002-a-word-is-known-or-unknown-and-a-command-whose-program-word-is-unknown-is-its-own-type.md)) or an unwalked script ([ADR 0003](./0003-the-walk-is-an-iterator-that-yields-each-script-each-command-and-each-script-it-does-not-read.md)).

## Considered Options

- **Return the error as a value** (today; PowerShell `Parser.ParseInput(input, out tokens, out errors)`). sh-syntax and bashlex throw; a TypeScript caller catches by class.
- **A class for the runtime failure too.** No caller's next step differs from any other unexpected throw.

## Consequences

- C2. A guard catches every throw and refuses; a counter catches `ShellSyntaxError` only.

## Confirmation

- sh-syntax 0.8.7 `ParseError` and `ShSyntaxError` (`lib/sync/index.d.ts` re-exports `../common.js`); probe 2026-12-16: `echo "unclosed` gives `line 1:6: reached EOF without closing quote`.
- Tests to write: the unclosed quote throws `ShellSyntaxError` with line 1, column 6; `${(f)x}` in bash throws it; `bash -c 'echo "x'` throws it from the iterator with the nested text.
