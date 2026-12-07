# The command takes the value from stdin or a hidden prompt and never from its arguments

Status: Accepted 2026-12-07 (backlog #6350).

Decision-makers: Ezz, on 2026-12-07, for the verbs, the input and exit codes 0, 1 and 2: he approved the CLI on paper ("value from stdin with one trailing newline stripped, or a hidden prompt on a TTY; never argv"; "exit 1 absent, 2 unavailable"). The zukhruf implementer session of #6350 step 1, for exit codes 64 and 70 and for the prompt library, where the paper said "other numbers for other errors".

The arguments of a process are public on each OS: `ps` shows them to each user, and `/proc/<pid>/cmdline` is readable by all on Linux. A shell also keeps them in its history. Python keyring's `keyring set` reads the value with `getpass`, and macOS `security add-generic-password -w` with no value asks for it.

## Decision

- `keyring get <service> <account>` writes the value and a newline to stdout. A miss writes nothing and exits with 1.
- `keyring set <service> <account>` reads the value from stdin and removes one trailing newline, so `echo value | keyring set …` and `printf %s value | keyring set …` store the same value. When stdin is a terminal, it asks with a hidden prompt on stderr, through npm's own [`read`](https://github.com/npm/read) package with `silent: true`.
- `keyring del <service> <account>` exits with 1 for a miss.
- Three positionals exactly. A fourth word, such as a value, is a usage error: the command writes the usage to stderr, stores nothing and exits with 64.
- Exit codes: 0 done, 1 miss, 2 `KeyringUnavailableError`, 64 usage (`EX_USAGE` of sysexits(3)), 70 another error (`EX_SOFTWARE`), with the message on stderr. Node's own exit code for an uncaught error is 1, which a shell would read as a miss, so the command catches each error.
- `parseArgs` of `node:util` reads the arguments.

## Considered Options

- **A value in the arguments, as `security add-generic-password -w <value>` allows.** Each user of the machine can read it while the process runs.
- **A hand-written hidden prompt (raw mode on stdin).** `read` is maintained by npm and used by the npm CLI for its own password prompts.
- **Let an uncaught error exit with Node's 1.** A shell `keyring get s a || fallback` would take a broken store for a miss.

## Consequences

- A value with a trailing newline of its own needs two: `printf 'v\n\n' | keyring set …` stores `v\n`.
- The hidden prompt has no automated test: node:test has no terminal. It is checked by hand.

## Confirmation

- `src/keyring.test.ts`, the suite "the keyring command": `get` prints the value and a newline; a miss exits with 1 and writes nothing; `set` strips one trailing newline (three rows); `set` with a value in its arguments exits with 64 and stores nothing; `del` exits with 0, then 1; six usage rows exit with 64; `get`, `set` and `del` exit with 2 with no reachable store.
- Mutations on `dist/cli.js` (`mutate.mjs`, devbox, 2026-12-07): M5 (the newline kept) CAUGHT, 2 tests; M6 (a fourth word allowed) CAUGHT, 1 test; M7 (a miss of `get` exits with 0) CAUGHT, 1 test.
