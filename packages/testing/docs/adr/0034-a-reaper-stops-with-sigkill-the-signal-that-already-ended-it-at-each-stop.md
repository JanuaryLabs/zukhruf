# A reaper stops with SIGKILL, the signal that already ended it at each stop

Superseded in part on 2026-12-23 (#5785) by [ADR 0060](./0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md): the reaper of this package is gone. The decision holds for the reaper of `@zukhruf/docker-reaper`, whose container also stops with SIGKILL ([ADR 0002 of `@zukhruf/docker-reaper`](../../../docker-reaper/docs/adr/0002-a-reaper-has-one-owner-ends-each-step-on-its-answer-and-leaves-the-rest-to-the-next-reaper.md), item 9).

The command of the reaper is `sh -c <script>` (`reaperRequest` in `src/docker/reaper.ts`), so `sh` is PID 1 of its container. The kernel gives a signal to PID 1 only when PID 1 has a handler for it, except SIGKILL and SIGSTOP ([pid_namespaces(7)](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html)). The script has no trap for SIGTERM. A stop through the engine (`docker stop`, or the stop of the engine at a restart of Docker Desktop or of dockerd) sends SIGTERM, the reaper does not end, and the engine sends SIGKILL after the stop timeout of the container: 10 s by default. moby v28.5.2 stops each container with its own `StopSignal` and `StopTimeout` (`daemon/stop.go`, `container/container.go` l.584-602), also at the stop of the engine (`daemon/daemon.go` l.1222-1234). It stops the containers in parallel, so one reaper makes the whole stop of the engine take 10 s more.

Measured on 2026-11-27 (backlog #5975):

- The test "a holder holds the reaper of its run again after a restart of the engine, and that reaper keeps the run’s objects", in a `docker:28.5.2-dind` engine on devbox: dockerd logged "Processing signal 'terminated'", and 10.0 s later "Container failed to exit within 10s of signal 15 - using the force" for the reaper and the test's `sleep` container.
- `docker stop` of a `docker:28.5.2-cli` container whose command is `sh -c 'while :; do sleep 0.05; done'`, on devbox: 10.54 s and exit code 137 with the default stop signal; 0.45 s and exit code 137 with `--stop-signal SIGKILL`.

A start after a kill is safe at each point of the reaper ([ADR 0022](./0022-a-reaper-starts-again-after-a-restart-of-its-engine-and-removes-itself-at-its-end.md)): its probe killed the reaper's process with SIGKILL 4 times, and the test "a holder holds the reaper of its run again after a kill of the reaper’s process, and that reaper keeps the run’s objects" does it each run.

## Decision

The container of the reaper has the stop signal SIGKILL (`StopSignal: 'SIGKILL'` in `reaperRequest`). A stop through the engine ends the reaper at once, with exit code 137 and the state that the SIGKILL after 10 s gave before. The restart policy works as before: `unless-stopped` starts the reaper again after a stop of the engine, and not after a stop by hand (ADR 0022).

## Considered Options

- **A trap for SIGTERM in the script**, for example `trap 'exit 143' TERM`. `sh` runs a trap only after its foreground command ends, so the sleeps of the passes and of the retries, and the long sleep of a reaper whose socket check failed, would delay the end. It also adds a second way to end, which must be safe at each point as well.
- **The SIGTERM of Ryuk.** Ryuk 0.14.0 takes SIGTERM as a request to finish: it closes its listener and then prunes (`main.go` l.15, `reaper.go` l.331-345). Ryuk does not outlive a restart of its engine. A reaper that pruned at the stop of its engine would remove the objects of a run whose holders still live, which ADR 0022 forbids.
- **An init process** (`HostConfig.Init`, the `docker-init` of the engine). It gives SIGTERM to `sh`, which is then not PID 1 and ends at once. It needs an init binary on the engine's host (`docker-init`, or `catatonit` on Podman): an engine without one fails the start of every reaper, and the reaper is not tested on Podman and socktainer (ADR 0022).
- **A shorter `StopTimeout`.** The reaper ignores SIGTERM, so each stop still waits for that time.
- **The `--shutdown-timeout` of the engine.** It sets only the whole wait of the engine's stop; each container keeps its own stop timeout (`daemon/daemon.go` l.1247-1267). The engine is also not the reaper's to configure.

## Consequences

- A stop of an engine that runs a reaper takes about 10 s less. The three tests that restart an engine, in one run of the nine tests of a second engine, on the devbox engine from the Mac: 22.1 s to 11.5 s, 24.9 s to 19.3 s, and 44.2 s to 35.4 s.
- A reaper has no time between a stop and its end. Before, it ran for 10 s more while its engine stopped.
- The test objects of those tests (`objectOn`, a `sleep` that is PID 1) have the same stop signal, for the same reason.
- The rebuild of the reaper (#5739, steps S3 to S9) keeps a reaper that a kill can end at each point. The stop signal goes with the container request, also into the package of S9.
- `EngineLease` and the claim of `DockerEngineStore` are containers of the same kind: `sh` as PID 1 with no trap. No test stops their engine. Backlog #6210 gives them the same stop signal.

## Amendment, 2026-12-11 (backlog #7525): the script is in the environment, not in the command

The command of the reaper is `sh -c 'eval "$REAPER_SCRIPT"'`, and the script is the last variable of its environment, `REAPER_SCRIPT`. `eval` runs the script in the same `sh`, so `sh` is still PID 1 with no trap, and this ADR holds as it is.

The engine's list of containers (`GET /containers/json`) carries the command of each container, and not its environment. At its end, each reaper lists every stopped reaper of its engine (`forget`), and the CLI's `-q` changes only what the CLI prints: the engine still sends each whole entry. With the script in the command, the entry of a reaper was 22,270 bytes, of which 19,288 were the command; with the script in the environment it is 2,068 bytes, with a command of 29 bytes (measured on 2026-12-11 with `curl` on the socket of the local engine, for a reaper that `reaperRequest` made). With 635 kept reapers (ADR 0031) that list was 11.6 MB, and it took 5 to 9.5 s while about 35 reapers ended at once, against a request time limit of 10 s: their lists hit it, and each such reaper was kept and made the next list longer (#7267, #7450). `forget` also reads the age of each stopped reaper from that list (`{{.CreatedAt}}`, in UTC, the time zone of the reaper), and no longer inspects each one.

`revive` reads the environment of a reaper with `docker inspect`, which has the script too: the settings come before it, and `value` takes the first line of a variable.
