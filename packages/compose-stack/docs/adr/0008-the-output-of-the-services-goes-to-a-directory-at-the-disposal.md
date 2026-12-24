# The output of the services goes to a directory at the disposal

Status: Accepted 2026-12-24 (backlog #6585).

Decision-makers: Ezz, on 2026-12-24, who ruled that the stack has no `logs()` and then chose that the stack always writes the output to a directory, and that each start names its own. The rest is the zukhruf session of that day. This record is about the person who looks for the cause of a failed test.

A test fails with "expected 200, got 500". The cause is in the log of the app. The disposal removes the container, and its log goes with it. Without `logs()` nobody can read it any more.

## Decision

1. `logDirectory` is a required setting of `start()`. The disposal writes the output of each service to `<logDirectory>/<service>.log`, before `docker compose down`.
2. The stack gives neither the path nor the text to the caller.
3. A log that cannot be written does not stop the `down`. The disposal then rejects with the error.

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

meddit's own stack has the same need: `saveLog(service, path)` of its `tools/test-stack/stack.ts`. Nothing is built or probed yet. The cost of a changed file in the context was measured in semantic-layer on 2026-12-24: a cached build took 0.7 s, and 6.6 s after one changed line in a test report.
