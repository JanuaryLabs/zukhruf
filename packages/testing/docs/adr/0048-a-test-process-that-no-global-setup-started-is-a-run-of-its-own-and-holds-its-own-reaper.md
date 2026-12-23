# A test process that no global setup started is a run of its own, and holds its own reaper

Superseded on 2026-12-23 (#5785) by [ADR 0060](./0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md): there is no run and no hold. What a process creates belongs to its `DockerOwner`, one for each engine and process. It still holds that a test process needs no global setup.

Amended on 2026-12-06 (#7229 step c) for item 4: the global setup, its worker thread, `ZUKHRUF_TESTING_RUN_ID`, `ZUKHRUF_TESTING_RUN_DIR`, `run.json`, the records and recovery are deleted. Each test process is a run of its own with no exception: `runId` of `src/docker/run-records.ts` is the run of every testbed and fixture of the process, and no environment variable gives another. `@zukhruf/nx` gives every project the same `node --test` command, with no tag `test:docker`, no global setup and no `--test-force-exit` (its ADR 0005).

Status: Accepted 2026-12-04 (backlog #7229).

Superseded in part on 2026-12-06 (#7229, step S2) for item 5's "through a testbed with a client of its own": every testbed of a process shares the process's client of an engine, which a testbed lends without its disposal, so no test disposes it ([ADR 0050](./0050-a-test-process-holds-one-client-of-each-engine-and-on-an-ssh-engine-its-own-ssh-connection-which-joins-no-control-master.md)).

Decision-makers: Ezz decided on 2026-12-04 ("Go: run per process"), after a peer check and a measurement of the reaper's cost. The zukhruf session of #7229 built it as step (b) of four.

Before this record, the run came only from the Docker global setup ([ADR 0006](./0006-a-killed-run-is-cleaned-by-nodes-global-setup-and-teardown.md)). It put the run's id in `ZUKHRUF_TESTING_RUN_ID` and the run's records in `ZUKHRUF_TESTING_RUN_DIR`, and a `DockerTestbed` read both from its `environment` ([ADR 0013](./0013-the-docker-area-is-a-testbed-that-takes-engine-api-bodies-and-the-run-is-not-part-of-its-api.md) item 2). A process with neither variable was outside a run: it held no reaper, `defaults()` gave `{ Labels: {} }`, it labeled nothing, `database()` wrote no record and named the database `test_<random>`, and `directory()` named the folder `zukhruf-testing-standalone-<random>`, which no reaper removes.

So a project that ran its Docker tests with no global setup left everything on the engine when a test process was killed. A probe on 2026-12-04 (#7229 P2, `~/.claude/scratch/7229-p2/`) SIGKILLed such a process on devbox: its dedicated server, its volume, its database in a shared server and its host folder stayed with no end. With the global setup, they were gone about 8 s after the kill. The nx test plugin gave the global setup only to a project tagged `test:docker`, and schema-drift, which had no tag, hung for 31 to 60 min (#7206).

The reaper itself needs no global setup. `ReaperHold.take` takes the engine, its endpoint, the run's id, its settings and a clock. It reads no record and no environment variable, and the reaper tests already used it with fake runs. The leaders start the session in the test process too: testcontainers-node and testcontainers-go have no global setup, and start their Ryuk at the first container of the process or of the `go test` invocation (`~/.claude/scratch/research/7229-per-process-run.md`).

## Decision

1. **A test process that no global setup started is a run of its own.** One `randomUUID()` at the top of `src/docker/run-records.ts` is the run's id for every `DockerTestbed` and database fixture of the process. `readRunId(environment)` gives the `ZUKHRUF_TESTING_RUN_ID` of the environment when the global setup set it, and else that id. So all testbeds of the process share one hold on one reaper on each engine (the `reapers` map of `testbed.ts`).
2. **Each create holds the run's reaper first, in every process.** The path is the one of ADR 0020: a creator lease, then `ReaperHold.take`, then the create. A process that is killed closes its hold, and its reaper removes its containers, volumes, database records and host folders. A process that never creates on an engine still makes no engine call.
3. **The branches for a process outside a run are gone.** `defaults()` always holds the reaper and gives the run's label. `createSharedDatabase` always writes the record, and `databaseName` always puts the run's id in the name. `directoryPrefix` takes an id, and the prefix `zukhruf-testing-standalone-` is gone. `readRun`, its type `ProcessRun` and its check that both variables are set together are gone: no test process reads the run's directory. Only the global teardown, in the runner, reads `ZUKHRUF_TESTING_RUN_DIR`.
4. **The global setup stays for now.** While a project gives it, its test processes are one run, as before: the setup's id wins over the process's own. Its records, `run.json`, recovery and the run's SSH connection stay, because they serve that connection: recovery removes the folder of the sockets of a runner that was killed. Step (c) of #7229 deletes the setup, its worker thread, `ZUKHRUF_TESTING_RUN_ID`, `ZUKHRUF_TESTING_RUN_DIR`, the records and recovery together.

5. **The end of a hold's output is handled in every case.** A process outside the setup's run now holds a reaper over its own client, and on an SSH engine often over a control master that another test process hosts (`share()` of `@zukhruf/ssh`). Before this item, the watch of a hold treated only an end, `IncompleteOutputError`, `ETIMEDOUT` and `EPIPE` as the end of its output, and left any other failure as an unhandled rejection, so the process exited with code 1. The gate of steps (a) and (b) showed two: `ClientDisposedError` when a test disposes the client of its testbed, and `ChannelError` ("the control master closed the connection") when the process that hosted the shared master ends (docker-global-setup.integration.test.ts, "whatever their version" and "a server younger than the TTL is kept"). Now each failure of the output ends the hold, as each failure of the attach ends an engine lease:
   - after the disposal of its client, the hold ends for good, `ReaperHold.ended()` resolves, and the testbed forgets the hold, as it forgets a process lease that closed. The next create of the process, through a testbed with a client of its own, takes a new hold;
   - after any other end or failure, the hold is taken again at once, as after an end of its output (ADR 0020, item 7).

## Considered Options

- **Adopt any running reaper of the engine** (testcontainers-node reuses a running Ryuk and takes its session id). Fewer reapers, but it adds a list call and adoption code, and the objects of this process then live until the run of another user or machine on a shared engine ends.
- **One run for each parent process** (testcontainers-go hashes the parent's PID and start time). Node has no API for the start time of the parent, and two `node --test` runs started one after the other from one shell would share one id.
- **Keep the run only in the global setup, and make the nx plugin infer the setup from the imports.** Each runner that is not nx (a plain `node --test`, an editor) would still leave everything behind.

## Consequences

- With no global setup, each test file that creates on an engine starts one reaper and one creator lease. A full zukhruf run has about 40 such files, against 7 runs today. Measured on a CI-speed replica of devbox (`~/.claude/scratch/7229-measure/`), one reaper is ready in 0.28 s alone, and 40 that start at once are ready in at most 10.7 s, about 0.25 CPU-s each. `node --test` starts about 3 files at once on a 4-CPU runner.
- The objects of a child process that a test starts with no `ZUKHRUF_TESTING_RUN_ID` belong to the child's own run, and go when the child ends, not when its parent ends.
- `defaults()` now calls the engine in every process: a test file that calls it with no Docker fails with "Docker is required for container-backed tests".
