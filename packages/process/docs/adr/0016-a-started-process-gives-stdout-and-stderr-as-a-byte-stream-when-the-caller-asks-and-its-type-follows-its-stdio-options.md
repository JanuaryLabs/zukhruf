# A started process gives stdout and stderr as a byte stream when the caller asks, and its type follows its stdio options

Status: Accepted 2026-11-28 (backlog #6442, #6356).

Decision-makers: Ezz, on 2026-11-28: "Add it" (stdout), "Add it too" (stderr), and the go on #6356. The type shape is the session's, from the leaders below.

A started process gives stdout only as lines (`lines()`, [ADR 0006](./0006-a-started-process-is-ready-at-a-line-or-a-message-that-the-caller-names-and-an-end-before-it-rejects.md)) and stderr only as its last 16 KiB (`stderrTail()`). Two consumers need more. sdk-it's three LSP tests read `Content-Length` frames from stdout with vscode-jsonrpc's `StreamMessageReader`, which needs the bytes, not lines (#6156). context-compiler's three `running` launchers count every stderr line that their preloads write (108 calls, #6157). And `start({ stdin: 'pipe', stdout: 'inherit' })` types `stdin` as `Writable | null` although it is piped (#6356), because only an all-piped start gives a `PipedProcess`.

## The leaders

| Leader | A pipe the caller reads                                        | How the type follows the options                               | Link                                                                            |
| ------ | -------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Go     | `cmd.StdoutPipe()`, `cmd.StderrPipe()` give an `io.ReadCloser` | a separate call per stream                                     | https://pkg.go.dev/os/exec#Cmd.StdoutPipe                                       |
| Python | `Popen(stdout=PIPE).stdout`                                    | none: `None` unless piped                                      | https://docs.python.org/3/library/subprocess.html#subprocess.Popen.stdout       |
| .NET   | `RedirectStandardError` then `StandardError`                   | none: throws unless redirected                                 | https://learn.microsoft.com/dotnet/api/system.diagnostics.process.standarderror |
| Bun    | `Bun.spawn({ stdout: 'pipe' }).stdout`                         | `Subprocess<In, Out, Err>`: each stream is typed by its option | https://bun.sh/docs/api/spawn                                                   |
| Deno   | `new Deno.Command(f, { stdout: 'piped' }).spawn().stdout`      | none: throws unless piped                                      | https://docs.deno.com/api/deno/~/Deno.ChildProcess                              |

Each gives the raw stream when the caller asks for it. Only Bun's type says which streams exist, so a read of a stream that was not piped does not compile.

## Decision

- `stdout: 'stream'` gives `stdout`, a `Readable` of bytes, and no `lines()`: the caller reads stdout, so the package does not. A start with `'stream'` takes no `ready.line`.
- `stderr: 'stream'` gives `stderr`, a `Readable` of bytes, and no `stderrTail()`: the caller reads stderr, so the package keeps no tail, and a `ProcessEndedError` or `ExitError` of such a process holds no stderr.
- The result of `start(options)` is typed by its options, as Bun's `Subprocess`: `stdin` is a `Writable` only for `stdin: 'pipe'` (and absent otherwise), `lines()` only for a piped stdout, `stdout` only for `'stream'`, `stderrTail()` only for a piped stderr, `stderr` only for `'stream'`. The type is `Process<In, Out, Err>`; `Process` alone is any started process, with the members that every one has, and the default start gives `Process<'pipe', 'pipe', 'pipe'>`. One generic signature replaces the two overloads and the `PipedProcess` cast; `PipedProcess` stays the name of a process with stdin and stdout piped, whatever its stderr, which `Coprocess` takes. A coprocess whose stderr is not piped has no tail, so its `ProcessEndedError` holds no stderr.
- `NodeCommand#start` keeps its own types: its stdout stays piped and its stderr takes no `'stream'`, so `NodeProcess#process` is a `Process<'pipe', 'pipe', 'pipe'>`.
- `run()` does not change: a run reads both streams to its end.

## Considered Options

- **Methods `stdoutStream()` and `stderrStream()` on every process.** A process whose stdout went to a socket would have one too, and each call would have to throw.
- **Lines of stderr (`stderrLines()`) beside the tail.** Lines serve context-compiler, but not a byte protocol, and stdout would still need bytes.
- **`'stream'` with a type per option.** This option was selected.

## Consequences

- sdk-it's three LSP tests and context-compiler's three `running` launchers move onto `Command#start`.
- A caller that read `stdin` of a non-piped start gets a type error, not `null`. The `assert.ok(stdin !== null)` line in packages/testing/src/scripts/docker-global-setup.integration.test.ts goes.
- A caller that read `lines()` or `stderrTail()` of a stream that it did not pipe gets a type error, not an empty value. In this repository the reaper test of `@zukhruf/testing` and the program of `@zukhruf/pipes` changed; elt's `eventkit-store.ts` names `Process` for a start with `stdin: 'ignore'` and reads `lines()` and `stderrTail()`, so it names `Process<'ignore', 'pipe', 'pipe'>` when it takes this release.
- A `'stream'` holds the bytes that came before the first read. Node.js resumes each stdio stream that has no reader when the child exits and drops what it held, so the package pipes the stream into a `PassThrough` in the tick of the spawn, as it builds the lines and the tail.
- A `'stream'` that nobody reads makes the process wait at its write, as a pipe in a shell does.

## Confirmation

- Red before the code (2026-11-28): the three runtime tests of `src/streams.test.ts` failed, because execa refused `'stream'` (`The stderr: { file: '...' } option must be used instead of stderr: '...'`). With the stream handed over raw, the stdout test read `''` instead of the frame, which is the drop at the exit; the `PassThrough` made it green.
- `src/streams.test.ts`: a `'stream'` stdout gives the `Content-Length: 2\r\n\r\n{}` frame, with no newline, as `Buffer` chunks after the process ended; a `'stream'` stderr gives all 100 000 bytes; the `ProcessEndedError` of a `'stream'` stderr holds `''`; and a type test with `@ts-expect-error` for each member that an option leaves out, and `const stdin: Writable` for `{ stdin: 'pipe', stdout: 'inherit' }`.
- The mutation prover caught each claim: the raw stream, a `utf8` stream and a stream that strips `\r` (stdout); a tail-capped stderr; a tail fed from a `'stream'` stderr; and each branch of the `Process` type, the `ready` type and `PipedProcess` (by the type check of `tsconfig.spec.json`).
- 143 tests of the package pass three times, and every project of the repository that depends on `@zukhruf/process` type-checks.
