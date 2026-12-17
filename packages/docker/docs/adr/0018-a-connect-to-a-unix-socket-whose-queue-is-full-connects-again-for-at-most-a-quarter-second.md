# A connect to a Unix socket whose queue is full connects again for at most a quarter second

Superseded in part on 2026-12-17 (#9127) for "a request must never go twice". A `GET` or `HEAD` whose kept connection closes before the answer goes once more on a new connection ([ADR 0020](./0020-a-get-or-head-whose-kept-connection-closes-before-the-answer-goes-once-more-on-a-new-connection.md)).

Status: Accepted 2026-12-02 (backlog #6920).

Decision-makers: the zukhruf session of #6920 (2026-12-02), from the kernel sources, the probes and the clients in Confirmation. Ezz decided the split that the evidence did not decide, on 2026-12-02: the client waits for a full queue, and a socket with no listener then fails about 0.25 s later.

A Unix socket has a queue of the connections that the engine did not accept yet. When many clients connect at the same moment, and the engine does not accept them fast enough, the queue becomes full. The facts:

- **macOS refuses the connect.** XNU makes the queued connection with `sonewconn()`. When the queue is full, `sonewconn()` gives nothing, and `unp_connect` returns `ECONNREFUSED` ([uipc_usrreq.c of XNU at f6217f8](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/kern/uipc_usrreq.c#L1404-L1406)). A blocking connect gets the same refusal. The queue holds at most `kern.ipc.somaxconn` connections, 128 on macOS, whatever `listen()` asks for.
- **Linux gives `EAGAIN` to a connect that does not block.** `unix_stream_connect` returns `-EAGAIN` when the queue is full and the socket does not block; a blocking connect waits for a place (`unix_wait_for_peer`) ([af_unix.c of Linux v6.12](https://github.com/torvalds/linux/blob/v6.12/net/unix/af_unix.c#L1609-L1614)). The connects of Node do not block: libuv calls `connect()` once and gives each error but `EINPROGRESS` to the callback, with no retry ([src/unix/pipe.c of libuv at 38a2ba8](https://github.com/libuv/libuv/blob/38a2ba80088ef38d968cfbf05455adcedd35919f/src/unix/pipe.c#L318-L326)).
- **A socket file with no listener also gives `ECONNREFUSED`**, on both systems. A stopped Docker Desktop leaves its socket file behind. The client cannot tell this case from a full queue on macOS.
- **The package failed at once.** `ECONNREFUSED` was a `ConnectionFailedError` at the first connect. `EAGAIN` was not in the list of connection failures, so a full queue on Linux gave the error of Node.
- **It failed a test run.** `@zukhruf/testing` forwards each connection of a run to an `ssh://` engine through one Unix socket. In two gates of `mutex:test` on the devbox engine, 145 and 132 tests failed with `ECONNREFUSED` on that socket. The socket file and its listener stayed, and the same listener served the other tests of the same file. A probe through the real forwarder refused 199 of 4 × 100 connects and 501 of 8 × 100 (#6920). The size of the queue is a setting of the system, so the listener cannot ask for a larger one.

## Decision

`UnixSocketDialer` connects again when a connect fails with `ECONNREFUSED` or `EAGAIN`. It waits between the connects, and it stops at 250 ms after the first connect. Then the last error is the `ConnectionFailedError`, as before.

1. The waits come from `Backoff` of `@zukhruf/async`: the first wait is at most 5 ms, each next one at most twice the one before, up to 40 ms, with full jitter (a random wait from 0 to that bound). The clients of one burst then connect again at different moments.
2. The waits run on the `clock` of `Docker.connect`. A library that waits takes its clock as an input ([root ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md)).
3. Only the connect of a Unix socket connects again. Each other code (`ENOENT`, `EACCES`) fails at once. A Windows named pipe and an `ssh://` engine do not use this dialer.
4. The retry is inside the dial, before the request has a connection. No byte of the request went out on a connect that failed, so no request goes twice.
5. `EAGAIN` joins the codes of a connection that did not open: after the last connect, it is a `ConnectionFailedError` with the message `Cannot connect to the engine at <host>.`.
6. The disposal of the client stops a dial that waits, and the transport closes a connection that a dial opened while the client closed.

## Considered Options

- **Fail at once, as before.** This is what Go, the Docker CLI and libpq do on a Unix socket. Go's `netFD.connect` gives each error but `EINPROGRESS`, `EALREADY` and `EINTR` to the caller ([net/fd_unix.go of Go 1.24.0](https://github.com/golang/go/blob/go1.24.0/src/net/fd_unix.go#L59-L60)). But those clients make few connects at once, and on Linux a C client that blocks gets the wait of the kernel. A test run makes hundreds at once, so a refusal fails dozens of tests through one shared `Docker.connect`.
- **Retry the whole request after a `ConnectionFailedError`.** A request can fail after its bytes went out (case (b) of [ADR 0011](./0011-only-a-failure-before-the-answer-is-a-connection-failure.md)), and the engine may have acted on it. A request must never go twice.
- **A larger queue on the listener.** `listen()` cannot pass `kern.ipc.somaxconn` (128 on macOS). The listener is also not always ours: it is the engine, or Docker Desktop.
- **Wait as long as the caller's signal allows.** A socket with no listener would then wait until the signal, and a call without a signal would never fail. A fixed short limit keeps the old result for that case, only later.
- **A fixed wait, as containerd's dialer polls a missing socket each 10 ms** ([pkg/dialer/dialer.go of containerd at 9f3f084](https://github.com/containerd/containerd/blob/9f3f084b43b203fe16cf7baeae01c0b63a87499c/pkg/dialer/dialer.go#L39-L53)). A fixed wait keeps the clients of one burst together, so they fill the queue again at the same moment. Exponential waits with full jitter spread them; Marc Brooker's measurement of competing clients found that full jitter does the least work ([Exponential Backoff And Jitter, AWS Architecture Blog, 2015](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)).

## Consequences

- A burst of connects to a busy Unix socket waits for a place, up to 250 ms, and connects.
- **Cost:** a socket file with no listener, such as the one of a stopped Docker Desktop, fails about 250 ms later than before. A socket that does not exist (`ENOENT`) and a denied socket (`EACCES`) still fail at once.
- The wait does not remove the limit of what is behind the socket. On the devbox engine, a burst of 8 × 100 `Docker.connect` through the forwarder of `@zukhruf/testing` now gets past the queue, so about 800 SSH channels open at once. Tailscale SSH on that machine fails most of them (`ssh-monitor: RPC channel closed`, after about 30 s), and the SSH connection of the run refuses each later channel. A probe of `@zukhruf/ssh` alone gives the same result for 800 channels at once, and 300 open. That limit belongs to the forwarder or to the SSH server, not to this package.
- A Windows named pipe does not change: libuv already waits up to 30 s for a busy pipe (`WaitNamedPipeW` in `pipe_connect_thread_proc`, [src/win/pipe.c of libuv at 38a2ba8](https://github.com/libuv/libuv/blob/38a2ba80088ef38d968cfbf05455adcedd35919f/src/win/pipe.c#L876-L878)).

## Confirmation

- `src/connection.test.ts`, "Docker.connect() to a Unix socket whose queue of connections is full": an engine in a worker thread stops its event loop after it listens, the test fills its queue until the system refuses a connect, and the first failed connect of the client lets the engine run again. Before the change, the test failed with `ConnectionFailedError` (`ECONNREFUSED`) on macOS. After it, `Docker.connect` resolves, and the engine got one `GET /_ping`. It passes on macOS (Node 26.13.1) and on Linux (`node:26-bookworm`, Node 26.14.0, where the refusal is `EAGAIN`).
- "a socket that does not exist is a ConnectionFailedError at once": the client gets a clock that never moves, so a wait on it would never end, and the connect still fails with `ENOENT`.
- "a socket file that a killed engine left behind …": it still fails with `ConnectionFailedError` and `ECONNREFUSED`, in about 0.3 s.
- The probe of #6920 (`backlog.mjs`): a listener that does not accept took 128 of 400 connects and refused 272 with `ECONNREFUSED` on macOS. With 1500 connects on Linux (`node:lts-alpine`, Node 26.14.0, `somaxconn` 4096, Node's backlog 511), it took 512 and gave `EAGAIN` to 988.
- The burst probe through the real global setup of `@zukhruf/testing` on the devbox engine, with `Docker.connect` of this package for each connect: 1 × 100, 2 × 100 and 4 × 100 all pinged, with no refusal (before: 199 of 4 × 100 refused). 8 × 100 had no refusal, and failed at the SSH channel (see Consequences).
