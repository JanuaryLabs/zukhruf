# A shared connection connects again after its SSH connection is lost, in every role

Status: Accepted 2026-12-05 (backlog #7276).

Decision-makers: Ezz approved on 2026-12-05 that the package fixes the gap for every role of `share()` ("yes and zoom out", backlog #7276).

[ADR 0013](./0013-processes-share-a-connection-by-controlmaster-and-controlpath-as-openssh-shares-one.md), in its amendment of 2026-11-19, made a joined connection run the election again when its master goes away. A connection under `ControlPath none`, a master, and a connection alone (`ControlMaster no` with no master, or `yes` when another process took the socket) kept one `Client`. When the server dropped it, each later channel failed with `Not connected` until `close()`. A master also kept serving its joiners over the dead connection, so they never elected again. A holder such as `@zukhruf/testing`'s `DockerHost` then learned of an idle loss only when its next request failed (probed 2026-12-05).

The leading tools keep two layers: a one-shot connection that exposes its end, and a long-lived handle that holders keep, which connects again after a loss or at its next use.

- OpenSSH's next `ssh` elects again. Its master's lifetime is its connection's: a failed read calls `quit_message`, which sets `quit_pending` (openssh/openssh-portable, `clientloop.c` lines 206 and 825), and the master unlinks `ControlPath` as it exits (`ssh.c` lines 1874-1875).
- gRPC's subchannel goes to IDLE when its transport disconnects, and from IDLE to CONNECTING at its next use (grpc/grpc-node, `packages/grpc-js/src/subchannel.ts` lines 275-278 and 464-472).
- The Docker CLI keeps no long-lived SSH object: each connection runs a new `ssh … docker system dial-stdio` (docker/cli, `cli/connhelper/connhelper.go` lines 55-67).
- Go's `ssh.Conn.Wait` (golang/crypto, `ssh/connection.go`) and our `Client.wait()` are the one-shot layer under such a handle.

The lines are those of each repository's default branch on 2026-12-05.

## Decision

Each connection of `share()` is a re-dialing connection: one handle that a holder keeps for good, while the SSH connection under it is replaced after a loss.

- **A loss is the end of `Client.wait()` with an error.** For a joined connection, a loss stays the close of the hold, or a socket that refuses a channel.
- **Every role runs the election again.** `ControlPath none` dials again. `no`, `yes` and `auto` run their election again, as ADR 0013 says for a joined connection. The time follows `ref()`, as there: at once while ref'd, and at the next channel while unref'd. Only the channels in flight at the loss fail.
- **A master whose SSH connection ends stops serving at once.** It removes the socket, closes its listener, and ends each connection that it serves, so the processes that hold it elect again, as OpenSSH's master exits with its connection. After `close()` with a live connection, ADR 0013's rule stays: the master serves until its last connection ends.
- **No registry and no timer.** The end of the `Client` drives the new election, with no state in the module, as [ADR 0012](./0012-a-control-master-serves-the-channels-of-one-connection-to-other-processes.md) requires.

## Considered Options

- **An end signal on `share()`.** An event or a promise for the end, as `Client.wait()` gives, would make each holder build the handle again. `DockerHost` had done it twice, and the joined role once inside this package: a third copy of one piece of knowledge, which the package owns.
- **Keep the gap and leave it to the caller**, as ssh2 and testcontainers-node do. Each holder of `share()` would then hold a handle that can die for good, which no leader that keeps a long-lived handle does.

## Consequences

- A holder of `share()` sees only the channels in flight fail after a loss; the next channel opens over a new SSH connection, also under `ControlPath none`.
- The processes that joined a master whose SSH connection ended elect again at once, in place of failing each channel over the dead connection.
- This ADR replaces, for a lost connection, ADR 0013's rule that a master serves until its last connection ends: see its status paragraph.

## Confirmation

- `src/shared-connection-loss.test.ts` ends the SSH connection under a connection of `share()` and checks that the next channel opens.
