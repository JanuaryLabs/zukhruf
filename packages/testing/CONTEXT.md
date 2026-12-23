# Testing

Native Node.js test registration and fixtures that an integration test acquires and disposes. The package owns no test data and no product wiring: those stay in the tests.

## Language

**Parameterized test**:
One test body registered separately for each named row in an explicit table. Also called a table-driven test. A parameterized suite repeats a group of tests for each row; each test owns its fixtures.

**Fixture**:
A resource that a test acquires and that cleans up when its scope ends: a container, a database, a server, a stream.
_Avoid_: Helper, harness (for the resource itself)

**Acquisition**:
A call that creates a fixture and returns its handle. The caller's signal ends each wait of it, and the call then rejects with the signal's reason (ADR 0045).
_Avoid_: Setup

**Handle**:
What an acquisition returns. Disposing it cleans up the fixture.
_Avoid_: Instance, connection

**Wait strategy**:
A function that resolves when the service of a container is ready, such as `forLogMessage`. The testbed runs it under the startup time limit (ADR 0036).
_Avoid_: Healthy (Docker's word for the status of a HEALTHCHECK), readiness check

**Startup time limit**:
The time that an acquisition gives its wait strategy, the readiness bound of a fixture: Postgres 60 s, MySQL and MariaDB 90 s, SQL Server 180 s.
_Avoid_: Timebox

**Engine**:
The Docker daemon that the environment selects as the Docker CLI selects it, local or over SSH. `@zukhruf/docker` does the selection and sends the requests; the package uses no Docker CLI. A handle keeps the engine it was created on.
_Avoid_: Host, daemon (for the selection)

**Testbed**:
The engine that the environment selects, as one test process uses it. A `DockerTestbed` acquires containers, volumes and directories on it. It marks a container with the owner of the process, and a volume or a directory with the run.
_Avoid_: Fixtures (a fixture is what the testbed acquires)

**Container**:
A container that this process started and owns. It stays after it stops, until disposal removes it.

**Service container**:
A container whose published port answers at the address of the engine's host from this machine, with no SSH channel: 127.0.0.1 for an engine on this machine, the address of the engine host for an SSH engine (ADR 0049). The interface `ServiceContainer` of a dedicated server and a shared server. The msw guard lets the process connect to the port of each service container of its testbeds.
_Avoid_: Server container

**Dedicated server**:
A service container that one handle owns: `serve()` of a `DockerTestbed`, or `start()` of a database, gives it; the type is `DedicatedServer`. Failure or disposal of the handle removes its container. It is the opposite of a shared server.
_Avoid_: Private server, own server

**Shared server**:
A service container that `reuse()` shares between processes, runs and versions of this package, one for each request; the type is `SharedServer`, which has no disposal. Its name and its label `dev.zukhruf.testing.server` hold the fingerprint of the request. The reaper of a run removes a shared server that is older than its time to live (TTL) of 1 day, when no process lease holds it.
_Avoid_: Global container, singleton

**Fingerprint**:
The SHA-256 hash of a request to `reuse()`: the container body after the testbed adds its defaults and the published port, and the `internalPort`. The order of the keys does not change it. It names the shared server of the request, `zukhruf-testing-<fingerprint>` when the request gives no `name`, and the label `dev.zukhruf.testing.server` of that server holds it (ADR 0019).
_Avoid_: Key, ID (for the hash)

**Stock**:
The empty databases that a shared SQL Server makes ahead, one after another under its create lock, named `zukhruf_stock_<uuid>`. `database()` takes the oldest by a rename to the test's name; a process that loses the race gets 911, 1205 or 5030 (another session is in the database) and tries the next, and an empty stock falls back to CREATE (ADR 0052).
_Avoid_: Pool (a pool here is a client's connections), cache

**Database record**:
A volume of a run, `zukhruf-testing-database-<name>`, that names one database of a shared server: its name, the id of its server and its kind, in labels. `database()` writes it before it creates the database (on SQL Server, at the take of a stock database, under its final name), and the disposal removes it after the drop. The reaper of the run drops each recorded database that a test process left, and visits no other shared server; any reaper's expiry pass removes a record, of any run, whose server the engine no longer has (ADR 0032, #7801). A login of a database of `database()` has a record of its own, `zukhruf-testing-login-<name>`, with its own labels: the name of the login, the id of its server and the database of its user; the reaper of the run drops the login before the run's databases (ADR 0054, #7869).
_Avoid_: Database lease, marker

**Template database**:
A database of a shared Postgres server that `template({ key, build })` builds once for each server and key, and that each `database()` of the template copies with `CREATE DATABASE … TEMPLATE`, as [Postgres names it](https://www.postgresql.org/docs/18/manage-ag-templatedbs.html). Its name is `zukhruf_template_` and a hash of the key, the image and the user. It is marked `IS_TEMPLATE` and takes no connection (ADR 0038).
_Avoid_: Snapshot (the word of Testcontainers for a copy that replaces one database), golden database, seed database

**Clone**:
A database that `database()` of a template creates as a copy of the template database, with `STRATEGY FILE_COPY`. It is a database of the run like the others: a database record names it, and the disposal drops it (ADR 0038).
_Avoid_: Copy, instance (the word of pgtestdb)

**Login**:
A SQL Server login that `login()` of a database handle creates for one test, with a user of the same name in that database that has no permission: the test grants what it needs. Its handle, `SqlServerLogin`, gives `user`, `password` and `config`. A login belongs to the server, not to the database, so its own disposal ends its sessions, then drops its user and the login, then removes its record, when `database()` made its database; the reaper of the run drops a recorded login that a killed test process left (ADR 0054, #7869).
_Avoid_: Account, read-only user (what it may do is the test's grants)

**Lease**:
A container of `@zukhruf/docker-lease` that lives as long as its holder process. When the holder exits for any reason, its connection closes and the engine removes the lease. A process lease tells a reaper that a test process uses one shared server now. `reuse()` takes one for each process and shared server. A creator lease tells a new reaper that the process that created it lives, until that process holds it (ADR 0033).
_Avoid_: Heartbeat, lock, Ryuk session

**Sweep lease**:
The lease that a reaper holds while it looks for the process leases of one shared server and removes that server. Its name comes from the fingerprint of the server, and it gets that name once it runs, so one reaper at a time sweeps a server. A test process of that server waits until the sweep lease is gone.
_Avoid_: Sweep lock

**Build lease**:
The lease that a test process holds while it builds an image that the engine does not have, such as the image with Full-Text Search of `SqlServer`. Its name comes from the tag of the image, so one process at a time builds that image. Another process waits for the end of the build lease, and then finds the image.
_Avoid_: Build lock

**Full-Text Search image**:
The one image of `SqlServer`, which it builds on the engine: SQL Server 2025 CU11 by digest with the package `mssql-server-fts` of the same server version. Its tag holds the hash of the Dockerfile, which names the base by digest (ADR 0027, ADR 0051).
_Avoid_: FTS variant, custom image

**OIDC issuer**:
The OAuth 2.1 and OpenID Connect authorization server that `OidcIssuer` starts: oidc-provider in the issuer image, which signs an email in through `login_hint` with no page, or through its sign-in page when a request has no `login_hint`, and mints RFC 9068 access tokens for the RFC 8707 resources of its settings. Each origin that a request reaches is an issuer of its own, on one key: the `iss` of a token is the origin its client used.
_Avoid_: Mock issuer, fake Auth0 (it runs a real authorization code flow, and holds no provider's paths)

**Issuer image**:
The image of the OIDC issuer, which the area builds on the engine from its build context in the package, `issuer.image/` (its `Dockerfile`, its own manifest `image.package.json` and lockfile, and the program `host.mjs`), tagged by the hash of those files. A compose file builds the same image from `dist/oidc/issuer.image`.
_Avoid_: Issuer container (a container runs the image)

**Client document**:
A Client ID Metadata Document (CIMD): the JSON at an https `client_id` that names a client's redirect URIs. The OIDC issuer serves each client document of its settings at `https://localhost:8443/clients/<name>`; `test` is the one of settings that name none.
_Avoid_: Registered client, client registration (registration is DCR, which the issuer refuses)

**Test token**:
A JWT that `issueToken` signs with the issuer's key from exactly the claims it is given, through a test-only route of the image: a token a verifier must refuse, such as an expired one.
_Avoid_: Fake token (its signature is real)

**Emulation**:
An engine whose architecture is not amd64 runs SQL Server's `linux/amd64` image through an emulator, such as QEMU or Rosetta 2 on an arm64 Mac. Microsoft does not support it. `SqlServer.emulation()` asks the engine and gives the reason, which a test passes as its `skip` when its claim holds only where amd64 is native (#5469).
_Avoid_: ARM mode, slow mode

**Run**:
The owner of what a test process creates on an engine, but for the containers of `start()`, `serve()` and `run()`, which belong to its `DockerOwner` (ADR 0060): it carries the run's label, and the run's reaper removes it. Each test process is a run of its own (ADR 0048).
_Avoid_: Session, scope

**Reaper**:
A container of one run on one engine (ADR 0020). The `DockerOwner` of a process has another one, of `@zukhruf/docker-reaper` (ADR 0060). It mounts a socket of the engine's host, and lets a holder in only after it finds itself through that socket. Each test process of the run holds it with one `cat` exec, and takes the hold again at once when it ends while the process lives. About 2 s after the last holder ended, it closes, so a later holder holds the next reaper of the run, and it removes the run's containers, drops the logins and then the databases that the run recorded (database records), removes the run's other volumes and its host directories, checks again a few times, removes the expired shared servers, then each database or login record, of any run, whose server the engine no longer has, then the expired stopped reapers, and exits.
_Avoid_: Ryuk, janitor

**Kept reaper**:
A reaper that stopped and did not remove itself, because a call of it hit its request time limit (ADR 0031). Its logs keep one line for each such call. It has the label of its run, and a later reaper removes it after 7 days.
_Avoid_: Dead reaper, stale reaper

**Hold**:
The one `cat` exec of a test process on the reaper of its run, that a `ReaperHold` takes before the process creates an object of its run on the engine (ADR 0020). It ends when the process exits, for any reason, and it does not keep the process running. When it ends while the process lives, the process takes it again at once, on the same reaper or on the next reaper of the run.
_Avoid_: Lease (a lease is a container), session

**Keep-alive byte**:
The one byte that a hold or a lease writes to the engine each 15 s while its `cat` runs (root ADR 0012). The engine sends it to the holder process. When the machine of that process went away with no close, nothing acknowledges the byte, so the kernel of the engine's host ends the connection, and the hold or the lease ends.
_Avoid_: Heartbeat (a heartbeat asks a question and waits for its answer), ping

**SSH connection**:
The SSH connection of a test process to the host of an SSH engine, of its own: it joins no control master (`ControlPath none`). The process holds one for its Docker client of each engine, which carries the Engine API and the holds, and one more for the shells of `DockerHost` (ADR 0050). At most 32 channel opens are in flight on the client's connection at once; an open channel holds no place (ADR 0015 of `@zukhruf/ssh`). The published ports of the containers do not go through it (ADR 0049).
_Avoid_: Tunnel, forward record

**Wait**:
A call that resolves when a fact is true, and that the test's signal limits. `waitFor` calls a check until it passes.
_Avoid_: Poll loop, sleep

**Area**:
A part of the package with its own import path, such as `docker` or `postgres`.
_Avoid_: Module, entry

**Temporary directory**:
A directory that `TemporaryFiles` creates for one test, below a parent directory: empty, or with the files of a record. Its handle gives the real path. Disposal removes it, and retries the removal for at most 1.8 s.
_Avoid_: Scratch directory, tmpdir

**Interception**:
A set of the test's handlers on the one msw network of the test process. The network answers each request with the handlers of the open interceptions of the request's async context, the newest first, and fails each request that no handler answers; a context made before any interception gets every open interception, and a context whose own interceptions are all closed reaches the network (#6881). An interception records a clone of each request of its scope, also one that a newer interception of the same test answered, and refuses each connection to an address that is not a loopback address, except the `host` and `port` of a server that a `DockerTestbed` of the process serves or reuses (#7229). A request to the origin `http://localhost` (port 80), which is what an HTTP request over a Unix socket becomes, passes through, and the interception does not record it. So does a request to a loopback host (`localhost` on any port, `127.0.0.0/8`, `::1`), or to a host:port that a testbed of the process published (#7333), from a context that opened no interception, such as a test that requests its own local server (#7116). The handlers of an interception also answer the requests of a child process that loads its preload, over its channel (ADR 0058).
_Avoid_: Mock server

**Channel**:
The connection from the preload of an interception in a child process to that interception: an HTTP server on a Unix socket (a named pipe on Windows) in the test process. Each request of the child is one channel request, and its answer is the channel response. A channel request without the token of the interception is refused (ADR 0058).
_Avoid_: Bridge, tunnel, remote server

**Test clock**:
The fake clock of one test, `TestClock` of the `clock` area. It moves only when its test steps it, and it settles before each move (ADR 0056). The model is pg-boss's `TestClock`.
_Avoid_: Idle clock, auto-advancing clock, fake timers (they replace globals)

**Step**:
A call that moves a test clock: `tick(ms)`, `next()`, `until(promise)` or `setSystemTime(now)`. Only a step fires timers, and one step runs at a time.
_Avoid_: Advance, run (sinon's `runAll` fires every timer)

**Settle**:
What a step does before each move and after each timer it fires: one real `setImmediate`, then `idle()` of each attached target, again and again until no target had to wait in one pass. It is pg-boss's `#settle`.
_Avoid_: Idle check, flush

**Attach**:
`attach({ idle })` of a test clock: the code that does the work counts its own work and gives the clock its `idle()`, which resolves `true` when it had to wait. Each settle waits for each attached target, and the returned handle removes it. It is pg-boss's `AttachableClock`, which `@zukhruf/async` declares.
_Avoid_: Register, subscribe

**Deadlock**:
The state in which `until(promise)` finds its promise still pending after a settle, with no timer armed: no step can settle the promise. `until` rejects with `DeadlockError`, as Go's `testing/synctest` fails a test whose goroutines are all durably blocked.
_Avoid_: Hang, stall (a hang waits for the test's timeout)

**Pending work**:
Work that held a test clock when the test ended: an attached target whose `idle()` had not resolved within 100 ms of the disposal, or a step that the test did not await. `PendingWorkError` lists it. The name follows Angular's `PendingTasks`.
_Avoid_: Busy resource, hold (a hold is the reaper's exec)

**Preload**:
A module that Node.js runs in a child process before the entry point of the child, from the `--import` flag. A preload of this package is a file of the package. Its URL gives it its settings.
_Avoid_: Loader, shim
