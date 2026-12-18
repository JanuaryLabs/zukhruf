# A script says where its text comes from

Status: Accepted 2026-12-18 (agent-plugin #9311). Amends [ADR 0003](./0003-the-walk-is-an-iterator-that-yields-each-script-each-command-and-each-script-it-does-not-read.md): each `Script` item carries `source: ScriptSource`.

Decision-makers: Ezz, on 2026-12-18 ("Add the field", agent-plugin #9311): `Script` gains a `source` field. The main session of #9311 decided the shape on the same day: a kind that is not a root names the script that holds its text.

The walk reads the startup files a nested shell reads (ADR 0012), so `zsh -c 'git status'` yields the text of `~/.zshenv` as a `Script` too. agent-plugin's shell-guard refused commands of that file as if the command line had written them. A host that checks only what the command carries needs to tell the line's text from a file's, and a kind alone does not tell it: an `eval` or a trap inside a startup file is text that came from the file.

## Decision

- `Script.source` is a `ScriptSource`. Three kinds are roots: `line`, `file` (`source` or `.`, and `/dev/null` on a shell's stdin) and `startup-file`, each file kind with its `path`.
- Every other kind (`argument`, `heredoc`, `here-string`, `pipe`, `eval`, `emulate`, `trap`, `alias`, `array`, `split`) names, in `in`, the `Script` whose text holds it: the script whose words carried the `-c` argument, the heredoc, the here-string, the pipe's left side, eval's or `emulate -c`'s words, the array or the split word.
- A script whose text carries the words of a script roots at that script. The text of an `alias` script is the alias's value followed by the rest of the words that named it, so its `in` is the script whose words named it, and its `definedIn` the script that ran the `alias` that defined it: `alias g=git` in `~/.zshenv` and `zsh -c 'g push --force'` give a script `git push --force` that is `in` the `-c` argument (and so the line) and `definedIn` the startup file. A host that skipped it by its definer would skip the line's own `push --force`.
- A trap's action is wholly the text of the script that ran `trap`, so its `in` is that script, not the one where the shell runs the action.
- A host follows `in` until it reaches a root. The package exports no helper for the walk up: it is a loop of three lines over a type the compiler checks.

## Considered Options

- **A kind with no link.** Simpler, but an alias, trap or eval in a startup file reads as the line's text, which is the false refusal #9311 is about.
- **A boolean "from the line".** It hides which file a text came from, and an alias defined in a file and used by the line is both.
- **An alias `in` its definer.** It names where the value came from, but the words after the alias are the using script's, so a host that skips file text would skip them (the main session of #9311, 2026-12-18: the safe option, `in` the user and `definedIn` the definer).
- **A separate kind for `/dev/null` on stdin.** It is an empty text the walk reads from a path, as `source` reads one; a kind of its own adds a case each host handles the same way.

## Consequences

- Every place that builds a `Script` names its source; `stdinFed`, the piped text of a pipe and the walk's alias and EXIT-trap records carry the script they came from.
- An alias whose value ends in a blank expands the next word as an alias too, which another script may have defined; `definedIn` names the definer of the first alias only.
- Where two paths join with one alias of the same text, or one EXIT trap of the same action, defined in different scripts, the join keeps the first path's record: its `definedIn` for an alias, its `in` for a trap.
- Each host that builds a `Script` test double sets `source`.

## Confirmation

- `src/script-source.test.ts`: one case per kind through `ShellParser.load()`, `parse` and `walk`, asserting `source.kind` and, for each derived kind, that `in` is the expected `Script`; an EXIT trap set by a `bash -c` script is `in` that script; an alias that a temporary home's `~/.zshenv` defines and `zsh -c 'g push --force'` uses is `in` the `argument` script, which is `in` the line, and `definedIn` the startup-file script.
