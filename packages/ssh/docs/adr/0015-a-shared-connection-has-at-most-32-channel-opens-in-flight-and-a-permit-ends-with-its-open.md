# A shared connection has at most 32 channel opens in flight, and a permit ends with its open

Status: Accepted 2026-12-04 (backlog #7229).

Decision-makers: Ezz decided on 2026-12-04 that each test process of `@zukhruf/testing` is its own run, and that the bound of channel opens of the run's connection moves into `share()` first ("Go: run per process", backlog #7229, build step a). The zukhruf session that built step a chose, from the code, where the bound lives and that it is a constant.

A shared connection (`config.share()`, [ADR 0013](./0013-processes-share-a-connection-by-controlmaster-and-controlpath-as-openssh-shares-one.md)) is one SSH connection that many processes use. The master opens the channels of its own process and of each process that joined it ([ADR 0012](./0012-a-control-master-serves-the-channels-of-one-connection-to-other-processes.md)). So the opens in flight on the connection are the sum of the dials of all these processes. No one caller sees that sum. Only the master does.

An SSH server can fail when one connection has too many opens in flight. Tailscale SSH 1.104.5 gives each forward open of a connection to the one ssh-monitor of that connection. Each write of the monitor's RPC has a 30 s limit. On devbox, 600 opens at once broke the connection: the opens failed at 31 s with `ssh-monitor: RPC channel closed`, and the connection then refused each later channel. With at most 32 opens in flight, 800 opens all opened in 6 to 14 s, unix and TCP alike. `@zukhruf/testing` found this and put the bound in the worker that holds the connection of a run ([testing ADR 0043](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0043-the-runs-ssh-connection-has-at-most-a-fixed-number-of-channel-opens-in-flight-and-a-permit-ends-with-its-open.md), backlog #6938). That ADR has the source lines of Tailscale SSH and the probe table.

Now each test process is its own run, and it reaches the engine host through `Docker.connect`, which calls `share()` (`@zukhruf/docker`, `src/ssh-engine.ts`). The worker goes away (#7229, step c). Without the bound in `share()`, a burst of the test processes of a run reaches the monitor with no limit again.

## Decision

Each connection that `share()` owns opens at most 32 forward channels at a time. A dial takes a permit of a `SemaphoreSlim` (`@zukhruf/async`) before its open, and gives it back when the open resolves or fails. A dial that finds no free permit waits in line, first come, first served.

- **The bound is on the connection.** The master, a connection of this process alone under `ControlPath none` or `ControlMaster no`, and a connection of this process when another process took the socket, each have one bound (`boundedDial` in `src/control/shared-connection.ts`).
- **The master's bound is the bound of every process that uses the connection.** The master serves the dials of the processes that joined it through the same bounded dial as its own (`serveConnection(this, …)`). A joined connection has no bound of its own: its opens go to the master.
- **A permit ends with its open, not with the channel.** A Docker client keeps its connections open for reuse, so a permit for the channel's life would make a new connection wait for one that never ends.
- **`direct-tcpip` and `direct-streamlocal@openssh.com` opens share the bound.** Both go through the same monitor.
- **A session opens at once.** A session also goes through the monitor, but a process starts few of them, as testing ADR 0043 found.
- **32 is a constant, not an option.** It is the number that testing ADR 0043 measured on devbox. No caller can choose a better number, because no caller sees the opens of the other processes.

## Considered Options

- **Keep the bound in the host (testing ADR 0043, and ADR 0014 of this package).** A host could bound the opens of a master that it builds with `ControlMaster.listen`. But `share()` builds its master itself, so a host of `share()` cannot pass an opener. And a bound in each process does not bound the sum of the processes on one connection.
- **An option of `share()`, such as `opensInFlight`.** ADR 0014 rejected `maxConcurrentOpens` on the master because the bound is a fact of the server, not of the master. That stays true for an option: each caller would have to choose a number for opens that it does not see. With a default, a caller would skip the choice, and the processes on one connection could give different numbers.
- **The bound in `Client`.** A `Client` belongs to one caller, who sees all its opens and can bound them, as ADR 0014 lets a host do. Go's `ssh.Client`, OpenSSH and ssh2 1.17.0 bound no open: ssh2's `ChannelManager` limits only the channel ids (`MAX_CHANNEL`, `lib/utils.js`), and its client has no option for opens.
- **OpenSSH's `MaxSessions`.** It is a setting of the server, and it counts sessions only. A forward can open up to `CHANNELS_MAX_CHANNELS` (16384) channels in OpenSSH.

## Consequences

- A burst of dials on a shared connection waits in the master's line, not in the server. On Tailscale SSH, no queued open reaches the 30 s limit of the monitor.
- An OpenSSH server needs no bound. On 127.0.0.1, against `sshd` of OpenSSH 10.5p1, the bound costs nothing that the probe can see: a burst of 800 TCP dials took 21 ms with `config.dial()` and 22 to 27 ms through `share()` (3 runs each, 2026-12-04). Over a link with a longer round trip, a burst of N opens takes at least N / 32 round trips. That is not measured.
- A joined process of an older version of the package goes through the bound of a new master. A master of an older version has no bound.
- In a run of `@zukhruf/testing` with its global setup, the test processes reach the worker's `docker.sock` and control master, not `share()`. So the worker's bound and this one do not apply to the same opens until step c removes the worker.
- Testing ADR 0043 gets a status paragraph when step c removes the worker. This ADR changes a part of ADR 0014 of this package: see its status paragraph.

## Confirmation

- `src/channel-opens.test.ts`, for each role of `share()` (ControlPath none; ControlMaster no with no master; ControlMaster yes; ControlMaster auto with a second `share()` of the process that joins the master), against an SSH server of the test process that holds each open: a burst of 128 dials, half unix and half TCP, has at most 32 opens in flight on the one connection, and each dial opens to its target while the ones before it stay open. Before the change, each role had 128 opens in flight. Of 64 dials whose first 32 opens the server refuses, 32 reject with `OpenChannelError` and 32 open, so a failed open gives back its permit.
- The probe of testing ADR 0043 on devbox gives the number 32.
