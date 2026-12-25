# output of a run keeps the order of each stream, and not the order between stdout and stderr

Status: Accepted 2026-12-25 (backlog #9281).

Decision-makers: the session of backlog #9281, on 2026-12-25, from the leaders and the probes below.

[ADR 0002](./0002-a-run-gives-its-end-as-a-value-an-exit-code-or-a-signal-and-rejects-only-when-the-process-cannot-start-or-its-signal-aborts.md) said that `output` holds stdout and stderr in the order that the process wrote them. The package cannot keep that promise. A run gives `stdout` and `stderr` apart, so the process writes to two pipes. The system keeps the order of the bytes in one pipe, and nothing records the order between two. This program reads each pipe when its event loop comes to it.

Probes of 2026-12-25 (Node.js 26.15.0, execa 10.2.1, Linux):

| The process                                          | This program       | The order between the streams was kept |
| ---------------------------------------------------- | ------------------ | -------------------------------------- |
| `sh` writes 10 lines, in turn to stdout and stderr   | reads              | in 0 of 200 runs                       |
| the same, with `2>&1`, so both are one pipe          | reads              | in 200 of 200 runs                     |
| Node.js writes `a`, `b` to stderr, `c`, 100 ms apart | reads              | in 20 of 20 runs                       |
| the same                                             | is busy for 600 ms | in 15 of 20 runs                       |

In each of the 400 runs of `sh`, the lines of one stream kept their order.

## The leaders

| Leader | Both streams in one text                                                   | Also apart                                    | Link                                                                              |
| ------ | -------------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------- |
| Go     | `CombinedOutput()`: the child gets one pipe for both                       | no: it fails when `Stdout` or `Stderr` is set | https://pkg.go.dev/os/exec#Cmd.CombinedOutput                                     |
| Python | `stderr=subprocess.STDOUT`: the child gets one pipe for both               | no: `stderr` is `None`                        | https://docs.python.org/3/library/subprocess.html#subprocess.STDOUT               |
| execa  | `all: true`: two pipes, merged as they are read; its example gives `1 3 2` | yes                                           | https://github.com/sindresorhus/execa/blob/main/docs/output.md#interleaved-output |

One pipe keeps the order and loses which stream a byte came from. No leader gives both.

## Decision

- `output` holds all of stdout and all of stderr, as this program read them. Each stream keeps the order written. The order between the two is not kept.
- A caller that needs the order gives the process one pipe: it runs the command through a shell with `2>&1`, and reads `stdout`.

## Considered Options

- **One pipe for both.** `stdout` and `stderr` would then be one text. Most callers read `stdout` alone, and `ExitError` needs the stderr.
- **An option that gives one pipe.** No consumer needs it: the callers in zukhruf, agent-backlog, capricious and elt print `output` in a failed assertion, or search it for the text of one stream.
- **No `output`.** Each of those callers would join the two texts itself.
- **Two pipes, and a promise that they can keep.** This option was selected.

## Confirmation

- `src/run.test.ts`, "output holds all of stdout and stderr, each in the order written, …": the process writes 4 MiB to stdout, a line to stderr, and 4 MiB to stdout, each after the one before it left the process. A pipe holds much less, so this program must read a part of stdout before the line and a part after it, at any load.
- Five mutants in memory fail it: `output` as stdout and then stderr, as stderr and then stdout, without stderr, with the parts of one stream out of order, and without the last newline.
