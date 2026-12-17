# The start folder, home and environment are inputs with no default

Status: Accepted 2026-12-16 (backlog #6301). Amended 2026-12-17 by #8849: `Start` has no `home` field; `~`, `$HOME` and a `cd` with no operand read the HOME of the start environment ([ADR 0010](./0010-the-environment-gives-each-variable-as-set-unknown-or-maybe-unset.md), its amendment of 2026-12-17). The decision below keeps its first wording. Amended 2026-12-17 by #8849 part 1: `Start` gains an optional `read`, the host's file reader ([ADR 0012](./0012-the-host-may-give-a-file-reader-and-the-walk-reads-sourced-and-startup-files-with-it.md)); without it the walk reads no file, so the package still reads nothing of the machine.

Decision-makers: Ezz, on 2026-12-16 ("Approve, build it"; D7 as proposed), on the change to callers (C4). The researcher session shell-paper wrote the design from the lib-creator rule "The clock, env and paths are required inputs with no default", zukhruf root ADR 0004 (the clock, line 21) and mvdan/sh.

`shell-lex.ts` takes the start folder, and reads the machine for the rest: `~` and `$HOME` call `os.homedir()` (`:568`, `:586`), `cd` with no operand goes to `homedir()` (`:1625`), and the start environment is empty (`:774`). A transcript recorded on another machine (agent-backlog's eval reads 14 days of Bash calls) then gets this machine's home. Probe 2026-12-16: `cd ~ && pwd` on the Linux devbox gives the folder `/Users/ezzabuzaid` from `homedir()`.

## Decision

- `walk(start)` takes `Start { cwd, home, environment }`. Each field is required. `null` says "not known": `cwd: null` makes each relative `cd` unknown; `home: null` makes `~` and `$HOME` unknown words.
- The package never reads `os.homedir()`, `process.cwd()` or `process.env`.

## Considered Options

- **Default `home` to `os.homedir()`.** Root ADR 0004 makes the clock a required input with no default (line 21), and the lib-creator skill extends that to env and paths; a default reads the wrong machine for a transcript.

## Consequences

- C4: the hook hosts pass `homedir()` and the hook input's `cwd`; agent-backlog passes `null`.

## Confirmation

- mvdan/sh `expand.Config.Env`: "If nil, there are no environment variables set. Use ListEnviron(os.Environ()...) to use the system's environment variables" (`expand/expand.go:43-46`).
- Tests to write: `cd ~` with `home: '/h'` gives the folder `/h`; with `home: null` gives `null`.
