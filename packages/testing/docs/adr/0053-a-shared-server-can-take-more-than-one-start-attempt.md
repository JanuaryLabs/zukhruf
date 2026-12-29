# A shared server can take more than one start attempt

Tests changed on 2026-12-29 (#11961): the two tests of a dedicated server whose first container exits, with one attempt and with two, are deleted. The other three stay.

Amended on 2026-12-23 (#5785): `reuse()` gets a shared server from `DockerOwner.reuse()`, not from `createOrGet()`. The testbed removes the server that exited, ends its use of it, and the next attempt begins another use ([ADR 0060](./0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md)). The decision holds.

Status: Accepted 2026-12-10 (backlog #6213).

Decision-makers: the zukhruf session of #6213, after main's CI went red on it again (CI run 48596511151).

SQL Server 2025 sometimes crashes at its own start on a native amd64 runner, before it is ready: `[AppLoader] Failed to load LSA: 0xc0000043 … This program has encountered a fatal error` (CI run 48596511151), or `0xc0070102` (CI run 46031673245). About 1 run in 10 fails this way, and a rerun passes. The crash is in the server process, not in the test or the testbed. Since ADR 0051 every SQL Server of this package runs that image, so every suite that uses one can meet the crash.

Testcontainers solves this in `GenericContainer.withStartupAttempts(n)` (testcontainers-java, `core/src/main/java/org/testcontainers/containers/GenericContainer.java`): `doStart()` calls `tryStart()` up to `n` times. Each `tryStart()` creates a new container, and when its start or its wait strategy fails, it logs the container's output and stops the container. The default is 1.

## Decision

`ServiceOptions` has `startupAttempts?: number`, 1 by default. `serve()` and `reuse()` take it: while a container exits before it is ready, the testbed removes that container with its volumes (`remove({ force: true, v: true })`) and starts a new one, until it has started `startupAttempts` containers. A shared server's container is removed by its ID, so a process that sees the exit after another process already replaced it removes nothing, and its next `createOrGet()` gets the new one.

Only an exit before ready starts another attempt. A container that still runs when its readiness time limit ends, a failed create or start, and an abort of the caller's signal reject at once, as before. A server that does not answer in time is slow or broken; another container repeats that wait.

When every attempt fails, the acquisition rejects with the error of the last attempt, as without the option. Its exit (`Container … exited with code … before it was ready:` and the container's output, ADR 0046) has the exit of the attempt before it as its `cause`, and so on to the first, so the exit code and output of each attempt stay readable.

Each server kind opts in with its own number. Only a kind whose image is known to crash at its start sets it.

## Considered Options

- **Retry each failure, as Testcontainers does.** Testcontainers retries also a wait strategy that times out. On a running server this multiplies the wait before a real failure shows, and hides a slow start instead of finding it.
- **A retry in the SQL Server fixture only, on the log line of the crash.** #6213's first plan. It matches Microsoft's text, which changed between the two crashes we saw, and a second server kind with a start crash would copy it. The exit before ready is the fact that the testbed already detects (ADR 0036).
- **Restart the same container.** A container that crashed can have left state in its writable layer and its volumes; a new container starts clean, as Testcontainers does.

## Consequences

- A suite that meets the crash takes one more server start instead of failing.
- A kind that opts in hides a server that always exits for `startupAttempts` starts before it fails.

## Confirmation

- Tests: `src/docker/testbed-start-attempts.integration.test.ts`: a dedicated and a shared server whose first container exits are ready with two attempts; a dedicated server with one attempt rejects with the first exit; a server whose every container exits rejects after three attempts with the last exit, each earlier exit as its cause, and leaves no container and no volume; a server that runs past its readiness time limit is started once.
- Mutation results, with the `mutate.mjs` of the write-test skill: 7 of 7 CAUGHT (no further attempt, a retry of every failure, a default of 2, the earlier exit dropped, the shared path with one attempt, one attempt too many, the volumes kept).
