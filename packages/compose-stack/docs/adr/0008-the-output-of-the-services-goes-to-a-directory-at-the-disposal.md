# The output of the services goes to a directory at the disposal

Tests changed on 2026-12-29 (#11961): the tests of a log of 7 MB and of a second start with the same directory are deleted. The other tests that the Confirmation names stay.

Status: Accepted 2026-12-24 (backlog #6585). Amended 2026-12-27 (#11676): in item 3, each failed start rejects with its own error. Before, one that was no `ComposeStackStartError` rejected with the `SuppressedError`, which hid why the start failed.

Decision-makers: Ezz, on 2026-12-24, who ruled that the stack has no `logs()` and then chose that the stack always writes the output to a directory, and that each start names its own. The rest is the zukhruf session of that day. This record is about the person who looks for the cause of a failed test.

A test fails with "expected 200, got 500". The cause is in the log of the app. The disposal removes the container, and its log goes with it. Without `logs()` nobody can read it any more.

## Decision

1. `logDirectory` is a required setting of `start()`. The disposal writes the output of each service, stdout and stderr in the order of the engine, to `<logDirectory>/<service>.log`, before `docker compose down`. The containers of one service follow each other in one file. The ingress is written too, as `ingress.log`, because its access log shows each request that it refused. A URL that `stack.fetch` refuses itself does not come to it. A start that fails after the create writes the same files.
2. The stack gives neither the path nor the text to the caller.
3. A log that cannot be written does not stop the other logs or the `down`. The disposal then rejects with the error. A start that failed with a `ComposeStackStartError` still rejects with one: its message has both failures, and its `cause` is the `SuppressedError` of the platform. A `ComposeCommandError` stays one too, with its own message and the same `cause`. Any other error of the start, such as the reason of an abort, reaches the caller as it is, without the failure of the disposal. All of this holds for each failure of the disposal, also one of the `down`.
4. The disposal stops each service at once, with no grace, before it reads the output, because the engine holds an unfinished line until the container ends. The joined containers leave after that, so no service logs that one went.
5. The bytes go to the file as a stream, because an app can log more than fits in memory.

## Considered Options

- **No output at all.** Each failure must be made again by hand with the stack left running.
- **One directory for all stacks, with a folder for each project.** The name of a project is random, so with 40 stacks nobody can tell which folder belongs to the failed test.
- **An optional directory.** The first failure on CI then has no log.
- **A callback for each line.** That is `logs()` with another name.

## Consequences

- A test that disposes its stack early and then reads the directory can still assert on a log. That takes an effort that a review sees.
- A second start with the same directory writes over the logs of the first. The caller makes a file name of the title of a test, because a title can be longer than a file name may be.
- The caller clears the directory. A killed process writes no log.
- The caller keeps the directory out of the build context of its images, for example with `.dockerignore`. Otherwise each run changes the context, and the next run builds the app again.

## Confirmation

meddit's own stack has the same need: `saveLog(service, path)` of its `tools/test-stack/stack.ts`. `src/service-output.test.ts` proves the items: both streams, a service with no output, two containers, `logging` with the driver `none`, a log of 7 MB, a failed and an aborted start, a log that cannot be written, and a second start with the same directory. Two things have no proof. A test of item 5 would write gigabytes. That the joined containers leave last (item 4) differs from the other order by a few milliseconds, which no probe in a service saw.

The file has what the engine keeps, and that depends on the log driver of the engine. Probed on 2026-12-24 with Engine 29.9.3: the driver `local` keeps each byte. The driver `json-file`, the default of Docker, puts U+FFFD in place of each byte that is not UTF-8, and it breaks a character that crosses the border of a 16 KiB piece of a long line.

The ingress runs squid through the entrypoint of its image for squid. With pebble, the init of that image, the access log did not reach the engine (probed on the same day).

The cost of a changed file in the context was measured in semantic-layer on 2026-12-24: a cached build took 0.7 s, and 6.6 s after one changed line in a test report.
