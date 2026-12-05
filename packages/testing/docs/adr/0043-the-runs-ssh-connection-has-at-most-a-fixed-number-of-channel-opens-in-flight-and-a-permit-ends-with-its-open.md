# The run's SSH connection has at most a fixed number of channel opens in flight, and a permit ends with its open

Superseded on 2026-12-06 (#7229 step c): the bound moved into `share()` of `@zukhruf/ssh` ([ssh ADR 0015](../../../ssh/docs/adr/0015-a-shared-connection-has-at-most-32-channel-opens-in-flight-and-a-permit-ends-with-its-open.md), step a, dce5bc24), where each connection that `share()` owns takes its opens through it, also the connection of a test process's Docker client, which joins no control master (ADR 0050). The run's SSH connection that held it here is gone with the global setup. The number, 32, and its reason, the one ssh-monitor of Tailscale SSH per connection, are the same.

Superseded in part on 2026-12-05 (#7229) for the forwards. No test process opens a forward any more: it reaches a published port directly at the address of the engine host, and the bound counts the channels at the run's `docker.sock` only ([ADR 0049](./0049-on-an-ssh-engine-a-test-reaches-a-published-port-directly-at-the-address-of-the-engine-host-not-through-an-ssh-channel.md)).

Status: Accepted 2026-12-02 (backlog #6938).

Decision-makers: the zukhruf session 8ce81b95 found the cause in the source of Tailscale SSH 1.104.5 and chose the bound. Ezz decided that `ControlMaster.listen` of `@zukhruf/ssh` takes a channel opener, so the TCP forwards share the bound. The build of #6938 set its number from a probe on devbox.

A run on an SSH engine holds one SSH connection to the engine host ([ADR 0024](./0024-a-run-holds-one-ssh-connection-to-an-ssh-engine-and-its-test-processes-reach-the-engine-host-through-it.md)), in a worker thread of the runner ([ADR 0041](./0041-the-runs-ssh-connection-lives-in-a-worker-thread-and-the-synchronous-global-teardown-closes-it-before-the-runner-exits.md)). Each connection of a test process to the run's `docker.sock` is a `direct-streamlocal` channel of that connection, and each forward of a published port, such as the port of a shared database server, is a `direct-tcpip` channel of it, through the control master at `ssh.sock`. The worker opened a channel for each accepted socket, with no bound.

On the engine host devbox, port 22 of the tailnet is Tailscale SSH 1.104.5. A burst broke the connection (#6920, #6893):

- 8 processes with 100 `Docker.connect` each got past the listen queue, and then about 75 % failed with `ECONNRESET` after about 32 s.
- `@zukhruf/ssh` alone opened 300 channels at once on one connection, and all opened. 800 failed after about 30 s with `ssh-monitor: RPC channel closed`, and the connection then refused every later channel.
- 11 mutex `SqlServerStore` files at once got 55 and 140 `Failed to connect … in 15000ms` while the server sat idle; the TCP forwards went through the same connection.

The source of tailscale v1.104.5 (`ssh/tailssh`) gives the cause. Each forward open of a connection goes to the connection's one ssh-monitor (`fwdmonitor.go` → `monitor_client.go`), which starts one `be-child ssh-fwd` for each open, one at a time. A unix forward keeps that child as the relay for the channel's life. Each write of the monitor's RPC has a 30 s limit (`rpcWriteTimeout`, `monitor_rpc.go:91`). When the queued opens hold a write past it, the RPC socket breaks: every waiting call fails with `ssh-monitor: RPC channel closed` (`monitor_client.go:235`), the teardown kills the open relays, so open channels reset, and the connection keeps the dead monitor, so it refuses each later channel. OpenSSH has no such limit: `MaxSessions` counts sessions only, and a forward can open up to `CHANNELS_MAX_CHANNELS` (16384). The leaders that carry Docker over SSH (docker's `connhelper`, `docker-modem`, client-go's port forward) bound nothing.

## Decision

The worker opens at most `OPENS_IN_FLIGHT` channels at a time on the run's SSH connection. A socket takes a permit of a `SemaphoreSlim` (`@zukhruf/async`) before its open, and gives it back when the open resolves or fails. The permit does not last for the channel's life: a Docker client keeps its connections open for reuse, so a bound on open channels would make a new connection wait for a keep-alive connection that never ends. A socket that waits for a permit waits in line, first come, first served.

The bound is a fact of the engine host, not of SSH, so it lives in this package's forwarder and not in `@zukhruf/ssh`: an OpenSSH server needs no bound.

`direct-streamlocal` and `direct-tcpip` opens go through the same monitor, so they share one bound. The worker builds one `ChannelOpener` of `@zukhruf/ssh` whose `dial` takes the permit, and opens each channel of `docker.sock` through it. It passes the same opener to `ControlMaster.listen`, so a forward of a test process, such as the port of a shared database server, takes its permit from the same semaphore ([ssh ADR 0014](../../../ssh/docs/adr/0014-a-control-master-serves-a-channel-opener.md)). A session of the master opens at once: it goes through the monitor as well, but a run starts few.

`OPENS_IN_FLIGHT` is 32. A probe on devbox (2026-12-02, #6938: a script that dials over one `@zukhruf/ssh` connection with the run's SSH flags, with and without a `SemaphoreSlim` bound, and counts `be-child ssh-fwd` relays on the host) opened N channels at once on a fresh connection and held each open until all N settled, as keep-alive Docker connections do:

| Opens in flight | Kind | N         | Result                                                                                               | Wall time   | 99 % of opens within |
| --------------- | ---- | --------- | ---------------------------------------------------------------------------------------------------- | ----------- | -------------------- |
| no bound        | unix | 50 to 400 | all open                                                                                             | 0.8 to 5 s  | 0.8 to 5 s           |
| no bound        | unix | 600       | 311 open, then 289 fail at 31 s with `ssh-monitor: RPC channel closed`                               | 31 s        | -                    |
| no bound        | tcp  | 100, 300  | all open                                                                                             | 0.5, 0.9 s  | 0.5, 0.9 s           |
| no bound        | tcp  | 600       | 162 open, then 438 fail at 31 s, the first with `monitor rpc: short write 0/60 bytes: … i/o timeout` | 31 s        | -                    |
| 1               | unix | 800       | 342 open in 180 s, the probe's limit                                                                 | 180 s       | 3.3 s                |
| 8               | unix | 800       | all open, 2 runs                                                                                     | 42, 102 s   | 2.5, 9.3 s           |
| 16              | unix | 800       | all open, 2 runs                                                                                     | 24, 24 s    | 1.9, 3.6 s           |
| 32              | unix | 800       | all open, 3 runs                                                                                     | 6, 13, 14 s | 0.7, 3.5, 3.6 s      |
| 64              | unix | 800       | all open                                                                                             | 4 s         | 0.9 s                |
| 8               | tcp  | 800       | all open                                                                                             | 22 s        | 0.6 s                |
| 16              | tcp  | 800       | all open                                                                                             | 14 s        | 0.5 s                |
| 32              | tcp  | 800       | all open, 2 runs                                                                                     | 8, 14 s     | 1.0, 0.9 s           |
| 64              | tcp  | 800       | all open                                                                                             | 6 s         | 0.9 s                |

More opens in flight give more opens a second, up to the point where the monitor breaks, between 400 and 600 opens on this host. The time of an open changes two to four times with the load of the engine host. 32 opens the bursts of a run in seconds; its slowest opens took 3.6 s, a ninth of the 30 s limit; and it stays a twelfth of the 400 that opened without a failure. 8 and 16 cost up to seven times the time and buy no failure fewer. 64 is faster again but halves that margin.

## Considered Options

- **A permit for each open channel.** A Docker client's keep-alive connections would hold every permit, and the next connection would wait forever.
- **The bound in `@zukhruf/ssh`.** A client of an OpenSSH server would pay for a limit that only Tailscale SSH has.
- **`docker system dial-stdio` instead of a forward.** Its session goes through the same monitor, and it starts a process for each connection.
- **K SSH connections, each with its own monitor.** Kept for later, only if the bounded connection opens too slowly for a run.
- **Fewer test files at once.** The `@zukhruf/nx` runner owns the concurrency (its ADR 0026); an engine host that cannot take the load is a capacity to fix.

## Consequences

A burst of connections waits in the worker's line, not in the monitor of Tailscale SSH, so no queued open reaches the 30 s limit. Each unix open still starts one relay process on the engine host for the channel's life (tailscale#22678); the TCP opens of the probe started none. Shells through the control master also go through the monitor (`ExecIncubator`) and stay unbounded; a run starts few of them.

## Confirmation

- Tests in `src/docker/ssh-forward.integration.test.ts`, against an SSH server of the test process: a burst of 128 connections, half at the run's `docker.sock` and half at a forward through its control master, has at most 32 opens in flight together, each to the target it asked for, and each connection opens while the others stay open; a failed open closes its connection and gives its permit to the next one.
- The probe above, and the real global setup on devbox with `OPENS_IN_FLIGHT` 32: 8 processes with 100 `Docker.connect` each got 800 of 800 pings, in 21 s and 14 s, and 16 processes with 100 each got 1600 of 1600, in 31 s. Before the bound, 8 × 100 lost about 75 % (#6920).
