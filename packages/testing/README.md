# @zukhruf/testing

Disposable fixtures for integration tests on Node.js: Docker containers and database servers, SQLite and DuckDB databases, BigQuery datasets and controlled streams. Each acquisition returns a handle that `await using` cleans up, also when the test fails. A reaper on the engine removes what a killed test process left behind.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Areas

Each area has its own import path, so a test loads only the drivers it uses. The drivers are optional peer dependencies: install the one an area names.

| Import                        | Gives                                                                 | Needs                      |
| ----------------------------- | --------------------------------------------------------------------- | -------------------------- |
| `@zukhruf/testing/async`      | `waitFor`, `retryUntilReady`                                          |                            |
| `@zukhruf/testing/clock`      | `TestClock`, `PendingWorkError`, `DeadlockError`                      |                            |
| `@zukhruf/testing/docker`     | `DockerTestbed`, `DedicatedServer`, `SharedServer`, `DockerDirectory` | a Docker engine            |
| `@zukhruf/testing/postgres`   | `Postgres`, `postgresPool`                                            | a Docker engine, `pg`      |
| `@zukhruf/testing/mysql`      | `Mysql`, `mysqlPool`                                                  | a Docker engine, `mysql2`  |
| `@zukhruf/testing/mariadb`    | `Mariadb`, `mariadbPool`                                              | a Docker engine, `mariadb` |
| `@zukhruf/testing/sqlserver`  | `SqlServer`                                                           | a Docker engine, `mssql`   |
| `@zukhruf/testing/clickhouse` | `ClickHouse`                                                          | a Docker engine            |
| `@zukhruf/testing/sqlite`     | `Sqlite`                                                              |                            |
| `@zukhruf/testing/duckdb`     | `DuckDB`                                                              | `@duckdb/node-api`         |
| `@zukhruf/testing/bigquery`   | `BigQuery`                                                            | `@google-cloud/bigquery`   |
| `@zukhruf/testing/streams`    | `StreamHarness`                                                       |                            |
| `@zukhruf/testing/msw`        | `Msw`                                                                 | `msw`                      |
| `@zukhruf/testing/promptfoo`  | `PromptfooFolder`                                                     | `promptfoo`                |
| `@zukhruf/testing/preload`    | `notInstalled`                                                        |                            |
| `@zukhruf/testing/oidc`       | `OidcIssuer`, `authorize`                                             | a Docker engine            |
| `@zukhruf/testing/typescript` | `TypeScriptConsumer`                                                  | `@typescript/native`       |

## Docker

A `DockerTestbed` acquires containers, volumes and directories on one engine. The `environment` that you give it, such as `process.env`, selects the engine as the Docker CLI does: `DOCKER_HOST`, `DOCKER_CONTEXT`, or the current context in the Docker config directory. The `@zukhruf/docker` client sends the requests to the Engine API, so no Docker CLI is necessary. The engine is connected on the first acquisition, and every handle keeps that engine. It can be a local Unix socket, the named pipe of Docker Desktop on Windows (`npipe://`), or an SSH engine (`ssh://`).

A test that needs Docker has no skip option. When the engine does not answer, the first acquisition fails with "Docker is required for container-backed tests" and the connection failure as the cause. Start Docker to run these tests.

```ts
import { DockerTestbed } from '@zukhruf/testing/docker';

const testbed = new DockerTestbed({ environment: process.env });

test('a holder in another container', async () => {
  await using volume = await testbed.volume();
  await using holder = await testbed.start({
    Image: 'node:lts-alpine',
    Hostname: 'app',
    Cmd: ['node', '--eval', 'setInterval(() => {}, 1000)'],
    HostConfig: { Binds: [`${volume.name}:/locks`] },
  });
  await holder.kill();
  const { exitCode, stdout } = await testbed.run({
    Image: 'node:lts-alpine',
    Cmd: ['ls', '/locks'],
    HostConfig: { Binds: [`${volume.name}:/locks:ro`] },
  });
});
```

| Member                                                                   | Gives                                                                                                                                                                                                                                                                                                                                                                                                                                    | Returns           |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `start(body, { name?, wait? })`                                          | A container this process owns. It stays after it stops, so its logs remain, until disposal removes it or the process loses its connection to the engine.                                                                                                                                                                                                                                                                                 | `OwnedContainer`  |
| `serve(body, { internalPort, name?, wait?, startupAttempts?, signal? })` | A dedicated server whose `internalPort` answers at its `host` and `port` from this machine. Failure or disposal removes it.                                                                                                                                                                                                                                                                                                              | `DedicatedServer` |
| `reuse(body, { internalPort, wait?, startupAttempts?, signal? })`        | One server per request, shared with the processes that use it at the same time. It ends with its last user, and has no disposal (see [Shared servers](#shared-servers)).                                                                                                                                                                                                                                                                 | `SharedServer`    |
| `run(body, { name? })`                                                   | A container that runs to completion. It gives the output and the exit code, and removes the container. A non-zero exit code does not throw.                                                                                                                                                                                                                                                                                              | `ExecResult`      |
| `volume()`                                                               | A named volume.                                                                                                                                                                                                                                                                                                                                                                                                                          | `OwnedVolume`     |
| `directory()`                                                            | A directory on the engine's host, for bind mounts. It has `mkdir`, `writeFile`, `readFile`, `chmod` and `symlink`.                                                                                                                                                                                                                                                                                                                       | `DockerDirectory` |
| `client()`                                                               | The process's `@zukhruf/docker` client of the engine, which every testbed of the process shares, for each other Engine API call, such as `info()` or `containers.find(id)`. It has no disposal: its type is `SharedDocker`, the API of `Docker` without `Symbol.asyncDispose` ([ADR 0050](./docs/adr/0050-a-test-process-holds-one-client-of-each-engine-and-on-an-ssh-engine-its-own-ssh-connection-which-joins-no-control-master.md)). | `SharedDocker`    |
| `image(tag, build, { signal? })`                                         | The image `tag` on the engine. When the engine has none, it calls `build(docker, { signal })`, which must tag the image `tag`. One caller at a time builds an image, across processes; the others wait and then find it.                                                                                                                                                                                                                 | `void`            |
| `defaults()`                                                             | The labels of the owner of this process, in the shape of a body: `{ Labels }`. What has them goes with the process.                                                                                                                                                                                                                                                                                                                      |                   |

The `body` is the body of a container create in the Engine API: `ContainerCreateRequest` of `@zukhruf/docker`. Write it with the fields of the Engine API, for example `Image`, `Cmd`, `Entrypoint`, `Env` (strings `KEY=value`), `Hostname`, `Labels`, and in `HostConfig`: `Binds`, `Tmpfs`, `Memory`, `NanoCpus`, `IpcMode` and `MemorySwappiness`. The testbed adds these values to each body before it creates the container:

- The label of the process's `DockerOwner`, in `Labels`. It replaces a label of the body with the same name. `reuse` does not add it, because a shared server belongs to all its users.
- For `serve` and `reuse`: `internalPort`, published on the address of the engine's host only: `127.0.0.1` for an engine on this machine; for an SSH engine, the address that this machine resolves for the host name that OpenSSH connects to, such as the tailnet address of devbox ([ADR 0049](./docs/adr/0049-on-an-ssh-engine-a-test-reaches-a-published-port-directly-at-the-address-of-the-engine-host-not-through-an-ssh-channel.md)).
- For `serve` and `reuse`: `startupAttempts`, how many containers the testbed starts when one exits before it is ready (default 1). It removes each dead container and its volumes, rejects with the last attempt's error when all fail, and never retries a readiness timeout of a container that still runs, as Testcontainers' `withStartupAttempts` does; SQL Server takes 3 ([ADR 0053](./docs/adr/0053-a-shared-server-can-take-more-than-one-start-attempt.md)).

The testbed adds no resources: no `Memory`, `CpuShares` or `NanoCpus`. The `HostConfig` of the body reaches the engine as it is ([ADR 0047](./docs/adr/0047-a-test-container-gets-no-memory-limit-cpu-weight-or-cpu-quota-from-the-testbed.md)).

Without `name`, the engine gives the container a name. `reuse` takes no `name`. `wait` says how the acquisition waits until the server is ready, on every acquisition (see [Wait strategies](#wait-strategies)). When the engine does not have the image, the acquisition pulls it, as `docker run` does.

`OwnedContainer`, `OwnedVolume`, `ExecResult` and `Docker` are types of `@zukhruf/docker`. A container has `id`, `exec({ Cmd })`, `logs()`, `kill(signal)` and `inspect()`. `exec` gives `exitCode`, `stdout`, `stderr` and `output`, and it does not throw for a non-zero exit code. The text keeps its last newline. Disposal removes the container with its anonymous volumes.

A `DedicatedServer` and a `SharedServer` are service containers (`ServiceContainer`): each has `container`, `host` and `port`: the address of the engine's host and the port that the engine published there, as the inspect of the container gives them. A client connects to them directly, also on an SSH engine: no SSH channel carries the connection ([ADR 0049](./docs/adr/0049-on-an-ssh-engine-a-test-reaches-a-published-port-directly-at-the-address-of-the-engine-host-not-through-an-ssh-channel.md)). An address that is not an address of the engine host fails the start of the container with the engine's error, such as `failed to bind host port …: cannot assign requested address`. A connection string of a database handle writes an IPv6 address in brackets. `cleanup()` and disposal of a `DedicatedServer` remove its container. A `SharedServer` has neither: the process uses it until it exits, so write `const`, not `await using`. Nothing is written to stderr. A wait strategy of `serve` and `reuse` gets the `ServiceContainer`: call `container.exec(...)` on it, and do not destructure `exec`.

A server is not ready when its wait strategy rejects or reaches its time limit ("Container … was not ready within … ms"), or when its container exits first. An exit ends the wait at once: the readiness error is "Container … exited with code … before it was ready", with the output of the container. The acquisition attaches to the container before it starts it, so it has this exit code and output also for a container that exits at once. With `startupAttempts` above 1, a container that exits before it is ready is removed with its volumes and a new one starts, for `serve` and `reuse`; each exit error has the exit of the attempt before it as its `cause`, back to the first ([ADR 0053](./docs/adr/0053-a-shared-server-can-take-more-than-one-start-attempt.md)). When no attempt is left, `serve` reads the output of the container, removes the container, and rejects. The message of the error has that output. Its `cause` is the readiness error. `reuse` removes an exited container and rejects with the readiness error. A readiness timeout of a container that still runs is never retried.

### Wait strategies

A container waits until it is ready by a wait strategy that the testbed runs under a startup time limit ([ADR 0036](./docs/adr/0036-a-service-waits-until-it-is-ready-with-a-wait-strategy-that-the-testbed-runs-under-a-startup-time-limit-and-a-container-that-stops-fails-with-its-exit.md)).

A service says how to wait until it is ready with `wait: { until, timeout }`. `until` is a wait strategy: `(target, signal) => Promise<void>`. `timeout` is the startup time limit in milliseconds. `serve()`, `reuse()` and `start()` take it:

```ts
await testbed.reuse(body, {
  internalPort: 5432,
  wait: {
    until: forLogMessage('database system is ready to accept connections', {
      times: 2,
    }),
    timeout: 60_000,
  },
});
```

`forLogMessage(message, { times })` resolves at the `times`-th line, since the container started, that contains `message` or matches it as a `RegExp`. It splits stdout and stderr into lines each on its own, and it rejects when the logs end before the line. The signal of a strategy aborts at the time limit and when the container stops. When a strategy rejects and the container is not running, the acquisition rejects with the exit of the container ("exited with code … before it was ready", with its output), not with the error of the strategy. A check that only a few places need, such as the SSH banner after `Server listening on`, is a strategy function at its place:

```ts
wait: {
  until: async (service, signal) => {
    await forLogMessage('Server listening on ')(service, signal);
    assert.match(await banner(service.port), /^SSH-2\.0-/);
  },
  timeout: 60_000,
},
```

### Shared servers

`reuse(body, options)` gives the server of this request. The processes that ask for the same request at the same time share one server. The request is the body with the published port. The order of the keys and the order of the `Env` entries do not select a different server. Different images, passwords, environments or labels select separate servers. The version of `@zukhruf/testing` does not: projects on different versions that send the same request share one server.

A shared server ends with its last user. A test process uses it from its first `reuse()` until it exits, so the server runs on between two tests of the process. Processes that overlap share the server. A run that overlaps with no other starts it cold. The server runs in the process namespace of a keeper, a small container that ends it when no process uses it ([ADR 0003 of `@zukhruf/docker-reaper`](../docker-reaper/docs/adr/0003-a-shared-container-has-a-keeper-that-ends-it-with-its-last-user.md)). [ADR 0060](./docs/adr/0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md) has the measured cost of the cold starts.

What the processes share inside the server lives as long as the server: a [Postgres template](#clone-each-database-from-a-template) and the stock of databases of [SQL Server](#sql-server).

A readiness timeout leaves the server running until its last user exits. When a shared server is gone, for example because somebody removed it, the next `reuse()` or `database()` begins another use and starts a new one. A database driver that is connected to a server that is lost sees only a refused connection, not the reason.

A shared server starts on the first `database()` call that needs it. When that call is in a test, the time limit of the test also counts the start of the server. Each fixture sets a time limit for the start, its readiness bound: Postgres 60 s, MySQL and MariaDB 90 s, SQL Server 180 s. When the server does not write its ready line in that time, the call fails with "Container … was not ready" and the output of the container. When the container of the server exits first, the call fails at once, with its exit code and output (see [Docker](#docker)). The first `database()` of a process also waits for the lease and the reaper of its `DockerOwner`, for the keeper of the server, and for the pulls of their images. These steps have no bound of their own, so only the time limit of the test bounds them. The default time limit of `@zukhruf/nx/test` is 300 s: it covers the slowest bound, SQL Server 180 s, and leaves 120 s for these steps and for the test (see [the test area](../nx/README.md#what-the-test-target-runs)). It does not cover each start attempt of SQL Server at its full bound, because each attempt has a bound of its own. When you change a readiness bound, change that default with it.

## What goes when a test process ends

Disposal cleans up after a test that ends. A test process that is killed (a timeout, Ctrl-C, an out-of-memory kill) does not dispose its handles. A running container does not stop by itself. Thus everything that a test process creates on an engine, but a shared server, has an owner: a `DockerOwner` of [`@zukhruf/docker-reaper`](../docker-reaper/README.md), one for each engine and process ([ADR 0060](./docs/adr/0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md)). When the process ends, for any reason, SIGKILL too, the owner ends, and its reaper removes what is left. The process does not wait for the reaper. This needs no setup file and no flag of `node --test`.

| What the process created                                                          | How it goes                                                                                                |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| The containers of `start()`, `serve()` and `run()`, and the volumes of `volume()` | The reaper removes them by the label of the owner.                                                         |
| The containers, volumes, networks and images that have the labels of `defaults()` | The reaper removes them by the label of the owner.                                                         |
| The folder of `directory()`                                                       | An undo step: the reaper removes the folder after the containers of the owner.                             |
| A database or a login on a shared server                                          | An undo step: the reaper drops it in the container of the server.                                          |
| A shared server                                                                   | It has no owner. Its keeper ends it when no other process uses it (see [Shared servers](#shared-servers)). |

An undo step is recorded on the engine before the folder, the database or the login is made, so a process that is killed just after the create leaves nothing. A folder is in the temporary folder of the host of the engine: `/tmp` on an SSH engine, else the temporary folder of this machine. The name of each database that `database()` creates on a shared server is `test_` and 32 random hex characters.

When the process loses its connection to the engine while it lives, its owner is lost, and all that the owner has goes too. Each later call on one of its containers rejects with an error whose `cause` is `LeaseLostError`. The process's use of each shared server ends too. The next create gets a new owner, and the next `reuse()` begins another use.

The [README of `@zukhruf/docker-reaper`](../docker-reaper/README.md#errors-and-limits) says what a reaper does when it cannot finish, and how to find what it left.

On an SSH engine, a test process holds one client of each engine for all its testbeds, over an SSH connection of its own that joins no control master (`ControlPath none`), and one more SSH connection for the shells of its host directories ([ADR 0050](./docs/adr/0050-a-test-process-holds-one-client-of-each-engine-and-on-an-ssh-engine-its-own-ssh-connection-which-joins-no-control-master.md)). Both connect with `ConnectTimeout=10`, `ServerAliveInterval=10` and `ServerAliveCountMax=2`, so a host that does not answer fails the connect and a connection whose host stops answering ends within 20 s. The published ports of the containers do not go through them: a test reaches them directly at the address of the engine host ([ADR 0049](./docs/adr/0049-on-an-ssh-engine-a-test-reaches-a-published-port-directly-at-the-address-of-the-engine-host-not-through-an-ssh-channel.md)). No test process starts an `ssh` process, and a test process that dies closes its channels. At most 32 channel opens are in flight on the connection of the client at once: a connection waits in line for its open, and gives its place back once its channel is open or refused, not when the channel ends, because Docker clients keep their connections open. Tailscale SSH hands the forward opens of one connection to one monitor process, and opens that wait in it past 30 s break the connection: on devbox, 600 at once did, 400 did not ([ADR 0015 of `@zukhruf/ssh`](../ssh/docs/adr/0015-a-shared-connection-has-at-most-32-channel-opens-in-flight-and-a-permit-ends-with-its-open.md)). The `@zukhruf/nx` test runner owns how many test files start at once (Node's default until a machine-wide limit, #6828) and refuses `--test-concurrency` (its ADR 0026, #6729): an engine that cannot take that load is a capacity to fix, not a reason to run the files in order.

When the machine of a test process goes away with no close, for example at a break of the network, the leases of the process stay until the engine's host ends their connections. Each lease writes one keep-alive byte to the process each 15 s. Nothing acknowledges that byte, so the kernel of the engine's host ends the connection after 15 s plus its retransmission limit: about 15.7 min with the Linux default of `tcp_retries2`. Until then, what the process created stays. On an engine host that you own, set `ClientAliveInterval 10` and `ClientAliveCountMax 3` in its `sshd_config`: `sshd` then ends such a connection after about 30 s ([root ADR 0012](../../docs/adr/0012-a-holder-on-a-docker-engine-writes-a-keep-alive-byte-each-15-seconds-so-the-engine-host-ends-the-connection-of-a-holder-that-went-away.md)).

Another Docker client can create containers, volumes, networks and images for the process, for example a sandbox launcher. Give it `await testbed.defaults()`: its `Labels` are those of the owner of the process. A client that takes the Engine API body uses them as they are; map them to the options of a client that has its own options. `defaults()` gives the labels only when the reaper of the process answered. Thus the reaper removes what the other client created with them after the test process ends. A list by these labels also returns the leases of the process.

## Databases

`Postgres`, `Mysql`, `Mariadb`, `SqlServer` and `ClickHouse` take the `environment`, such as `process.env`. The environment selects the engine. Each instance makes its own `DockerTestbed` from it. Each `database()` call gives a fresh database on a shared server (SQL Server takes one from its stock of databases made ahead, ADR 0052); disposal drops it. The name of the database is random. When a test process is killed before its disposal, or a drop in disposal fails, the reaper of the process drops the database (see [What goes when a test process ends](#what-goes-when-a-test-process-ends)). `start()` creates a dedicated server; disposal stops it.

`database({ signal })` and `start({ signal })` take the signal of the test, and so does `database({ signal })` of a Postgres template. Its abort ends each wait of the call: the pull of an image, the start of the keeper of a shared server, the build of an image, the start of the server, its readiness and the statement that creates the database. The call then rejects with `signal.reason`, an `AbortError` for `t.signal`, and leaves no database, dedicated server or connection of its own. The calls of a process for one shared server share its start, so an abort ends the wait of its own call only, and the process keeps its use of the server. Pass `{ signal: t.signal }`, so a call that waits on a slow engine fails at the test's limit with that error, not with a hung test ([ADR 0045](./docs/adr/0045-each-call-of-a-docker-backed-server-and-the-image-build-takes-the-callers-signal-and-each-wait-on-its-path-ends-at-its-abort.md)). `DockerTestbed.image()`, `serve()` and `reuse()` take the same option.

```ts
import { Postgres } from '@zukhruf/testing/postgres';

const postgres = new Postgres({ environment: process.env });

test('stores a record', async () => {
  await using database = await postgres.database();
  // database.connectionString. Close your clients before the scope ends.
});
```

A fixture is ready when its server writes its ready line to the logs of its container, and one query after that line answers. The lines are these:

| Fixture            | The ready line                                              | Why that line                                                                                                                                                                           |
| ------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Postgres`         | The second `database system is ready to accept connections` | The entrypoint's initialization server writes the first one, and it listens on its socket only.                                                                                         |
| `Mysql`, `Mariadb` | The line with `port: 3306  ` (two spaces)                   | The initialization server writes `port: 0`, and MySQL's X Plugin `port: 33060`. MySQL writes the port on its `ready for connections` line, and MariaDB on the `Version:` line after it. |
| `SqlServer`        | `Recovery is complete`                                      | The server can refuse the login of sa for a moment after the line, so the query logs in again every 250 ms while the login fails. The query also checks Full-Text Search.               |
| `ClickHouse`       | None                                                        | The server writes its log to `/var/log/clickhouse-server`, not to the console. Thus `ClickHouse` sends `SELECT 1` every 250 ms until it answers.                                        |

The handle has `connectionString`, `host`, `port`, `user`, `password`, `database`, `image` and `containerId`. `Mysql` and `Mariadb` handles also have `query(sql)`, and `SqlServer` handles `config` and `login()` (see [SQL Server](#sql-server)). Without an image, `Mysql` runs `mysql:lts` and `Mariadb` runs `mariadb:lts`. MariaDB 11 and later have no `mysql` client, so use `Mariadb` for a MariaDB image. A `Mariadb` connection string starts with `mariadb://`, because the `mariadb` driver accepts no other scheme. `SqlServer` takes no image: on every engine it runs one, SQL Server 2025 CU11 by digest with Full-Text Search, as Express ([ADR 0051](./docs/adr/0051-a-sql-server-runs-one-image-sql-server-2025-cu11-by-digest-with-full-text-search-as-express.md)). Microsoft builds it only for amd64, so an ARM engine runs it under emulation. `ClickHouse` takes an explicit `image`, and its `start()` gives a `ServiceContainer` of a dedicated server, so a test can create server-wide users and functions.

Each test of a file runs at once, so a shared server takes its connections from the engine's memory ([ADR 0042](./docs/adr/0042-a-database-server-takes-the-connections-that-an-eighth-of-the-engines-memory-holds-and-sql-server-gets-the-memory-of-its-default-workers.md)):

| Fixture            | Connections                                                                    | Data directory (tmpfs)                             | Server memory limit                                     |
| ------------------ | ------------------------------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------- |
| `Postgres`         | `max_connections`: an eighth of the engine's memory over 8 MiB, at least 100   | An eighth of the engine's memory, at least 512 MiB | None                                                    |
| `Mysql`, `Mariadb` | `--max-connections`: an eighth of the engine's memory over 4 MiB, at least 151 | An eighth of the engine's memory, at least 512 MiB | None                                                    |
| `SqlServer`        | No limit; the default workers of the engine's CPUs run them: 960 on 32 CPUs    | An eighth of the engine's memory, at least 2 GiB   | `MSSQL_MEMORY_LIMIT_MB` of 1024 + 4 MiB for each worker |

On a 64 GB engine, Postgres takes 966 connections, MySQL and MariaDB 1932, and SQL Server 4864 MB for 960 workers and a 7728 MiB disk, whose stock holds 120 databases ([ADR 0052](./docs/adr/0052-a-sql-server-keeps-a-stock-of-databases-made-ahead-and-database-takes-one-by-a-rename.md)). No container has a memory limit ([ADR 0047](./docs/adr/0047-a-test-container-gets-no-memory-limit-cpu-weight-or-cpu-quota-from-the-testbed.md)). A full disk is "No space left on device", and a full server refuses the next client. SQL Server with 2048 MB or less would halve its workers, and a login waits for a worker.

A Postgres server keeps its WAL in its data directory, and `max_wal_size` is a quarter of the disk ([ADR 0037](./docs/adr/0037-a-postgres-servers-data-directory-is-an-eighth-of-the-engines-memory-and-its-memory-limit-grows-by-that-disk.md)). A load that needs another disk gives `tmpFs`, as Testcontainers' `withTmpFs` does: each container path to the options of its tmpfs mount, as Docker's `HostConfig.Tmpfs` takes them. The entries merge over the mount of `/var/lib/postgresql`, so that path replaces its options. `max_wal_size` is a quarter of its `size=`; a mount with no `size=`, or `size=0`, keeps the Postgres default. The constructor refuses a `size=` that is not a number with an optional `k`, `m`, `g`, `t`, `p` or `e`, such as a percent of the RAM. A `database()` with `tmpFs` gets a shared server of its own.

```ts
await using server = await new Postgres({
  environment: process.env,
  tmpFs: { '/var/lib/postgresql': 'rw,size=1g' }, // max_wal_size 256MB
}).start();
```

`new Sqlite().database()` creates a file-backed database in a temporary directory, with a native `DatabaseSync` connection. The handle has `path`, the path of the database file, and `connection`, the `DatabaseSync`. Disposal closes the connection and removes the directory, including WAL files. `writeLock(path, durationMs)` holds a write lock from another process, which releases it after `durationMs`, even while the caller blocks in a synchronous write.

`new DuckDB().database()` creates an in-memory database. The handle has `connection`, a `DuckDBConnection` of `@duckdb/node-api`. Disposal closes the connection before the instance.

`new BigQuery({ projectId, location }).dataset()` creates a dataset in the project you name, in `location`. Both options are necessary. The name of the dataset is `test_` and 32 hex digits. The handle has `dataset`, a `Dataset` of `@google-cloud/bigquery`. Disposal deletes it with its tables and views. You provide the credentials.

### Clone each database from a template

A test whose schema is large spends most of its time on the migrations, because each `database()` starts empty. Meddit ran 73 migration files, 25 MB of SQL, in each test database: 6.5 s with no other load and 24-37 s while other tests ran (#5682). Since 2026-12-10 it clones each one from a template, as below (meddit #5683, #7781). A template database holds the schema once, and each test gets a clone of it in about 30 ms:

```ts
import { hash } from 'node:crypto';
import { glob, readFile } from 'node:fs/promises';

import { Postgres } from '@zukhruf/testing/postgres';

const files = (
  await Array.fromAsync(glob('migrations/*/migration.sql'))
).sort();
const postgres = new Postgres({ environment: process.env });

export const migrated = postgres.template({
  key: hash(
    'sha256',
    (await Promise.all(files.map((file) => readFile(file)))).join('\0'),
  ),
  build: (database) => applySchema(database.connectionString),
});

// in a test
await using database = await migrated.database();
```

`database()` of a template gives the same handle as `database()` of `Postgres`, with its pools and its disposal. The disposal drops the clone.

- **The first `database()` on a server builds the template.** It creates an empty database and calls `build` with its handle. Then it ends the pools of that handle, and ends each other session of the database, because a clone fails while a session is on its template (55006, "source database is being accessed by other users"). The database becomes the template: it is renamed to `zukhruf_template_` and a hash of the key, the image and the user, and it is marked `IS_TEMPLATE` with `ALLOW_CONNECTIONS false`.
- **`key` names everything that `build` reads**, such as a hash of the migration files. A new key builds a new template, so a template is never stale. The same key on the same server clones the template that a process built before, as long as the server lives.
- **One call builds, and the others wait.** The builder holds an advisory lock of the server (`pg_advisory_lock`) during the build, as Go's [pgtestdb](https://github.com/peterldowns/pgtestdb) does. The other calls, of this process or of other processes, wait for the lock, find the template, and clone it.
- **A failed build leaves no template.** When `build` throws, `database()` rejects with its error, the database is dropped, and the next call builds again. When the process dies during the build, Postgres releases its lock, and the reaper of the process drops its database, which has an undo step until the `COMMIT` that publishes the template (ADR 0038, ADR 0060).
- **A clone copies the files of the template.** `database()` runs `CREATE DATABASE … TEMPLATE … STRATEGY FILE_COPY`, and on Postgres 18 it sets `file_copy_method = clone`, so the kernel copies with `copy_file_range()`. For a template of 78 MB, a clone took 29 ms, against 160 ms with the default `WAL_LOG`, and it wrote no WAL, where `WAL_LOG` writes each block of the template to the WAL (#5682). Postgres 17 and older have no `file_copy_method` and copy the files themselves.
- **The templates take at most a quarter of the data directory.** A template lives as long as its shared server, which ends with its last user. After it builds a template, `database()` drops the templates that were cloned least recently, until all of them fit in a quarter of the data directory. The table `zukhruf_testing_templates` of the server's `postgres` database holds the time of each template's last clone. A clone of a template that was dropped builds it again.

`start()` takes no template: a dedicated server would build the template for each test.

### Take a pool from the database

A handle of `Postgres`, `Mysql` or `Mariadb` gives `pool(options)`, from `database()` and from `start()`. The handle owns the pool: a `pg.Pool`, a `MysqlPool` (a pool of `mysql2/promise`) or a `MariadbPool` (a pool of `mariadb`). A `SqlServer` handle gives `config` instead (see [SQL Server](#sql-server)). The disposal of the handle ends every pool of the handle, and then drops the database ([ADR 0026](./docs/adr/0026-a-database-handle-owns-its-pools-and-its-disposal-ends-them-before-it-drops-the-database.md)). Give the pool to the store under test, not the connection string.

```ts
import { Postgres } from '@zukhruf/testing/postgres';

const postgres = new Postgres({ environment: process.env });

test('counts the items', async (t) => {
  await using database = await postgres.database();
  const pool = database.pool({ max: 2 });
  await pool.query('CREATE TABLE item (id int)');
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM item');
  t.assert.equal(rows[0].n, 0);
});
```

The handle sets the database, the user and the password of the pool. The options are the `pg.PoolConfig` without `connectionString`, `database`, `user` and `password`, so a pool of a handle is always a pool of its database. The options set the rest, for example the size of the pool, the timeouts, or the host and the port.

To send a pool through a proxy, give the host and the port of the proxy in the options. In the example, the proxy is a `Proxy` of `@zukhruf/chaos` that a `Server` of `@zukhruf/net` serves. Declare the proxy and its serving after the database. Their disposal then comes first, and the closed sockets end the clients that wait for an answer:

```ts
await using database = await postgres.database();
await using proxy = new Proxy(
  { host: database.host, port: database.port },
  { clock: globalThis },
);
await using hop = await new Server(proxy.forward, {
  allowHalfOpen: true,
}).serve(new TcpEndpoint());
const pool = database.pool({
  host: hop.address.address,
  port: hop.address.port,
});
```

The disposal of a handle does these steps. `cleanup()` does the same.

1. `pool()` throws from now on.
2. For each pool, at the same time:
   1. It ends the pool, unless the test ended it already. The idle clients close.
   2. It destroys each client that is checked out now.
   3. It waits until the socket of each client has closed: the pool sends `remove` for each client.
3. It drops the database. The disposal of a `start()` handle removes the container.
4. If step 2.2 destroyed a client, the disposal rejects with the number of clients that it destroyed.

The disposal does not wait for a client that is checked out. When the disposal of a handle starts, each scope that the test opened after the handle has closed, because `await using` disposes in reverse order. A client that is still checked out then is a leak: a broken store, or work that the test did not await. Thus a broken store fails at its claim's limit, the test's signal, and its teardown adds no wait.

A test that has no handle, for example one that connects as another role, takes a pool from `postgresPool(config)`. Its disposal does step 2 for its one pool, and rejects when it destroyed a client:

```ts
import { postgresPool } from '@zukhruf/testing/postgres';

await using app = postgresPool({ connectionString: asRole });
await app.pool.query('SELECT 1');
```

A child process or a worker thread cannot take a pool of the handle. Give it `connectionString`, and let its pool end with its process. Declare the handle of the child after the database, so the child ends before the drop.

#### MySQL and MariaDB

The options of a `Mysql` pool are the `mysql.PoolOptions` without `uri`, `database`, `user` and `password`; the options of a `Mariadb` pool are the `PoolConfig` of `mariadb` without `database`, `user` and `password`. A `MysqlPool` has no `end`, no `[Symbol.asyncDispose]` and no callback `pool`, and a `MariadbPool` has no `end` and no `[Symbol.asyncDispose]`: only the disposal of the handle ends the pool, and `await using pool = database.pool()` does not compile. Neither driver tells when a pool is ending, a second `end()` rejects in both, and the `end()` of `mariadb` removes the listeners of the pool and waits up to 10 s for a checked-out connection.

```ts
import { Mysql } from '@zukhruf/testing/mysql';

const mysql = new Mysql({ environment: process.env });

test('counts the items', async (t) => {
  await using database = await mysql.database();
  const pool = database.pool({ connectionLimit: 2 });
  await pool.query('CREATE TABLE item (id int)');
  const [[row]] = await pool.query('SELECT COUNT(*) AS n FROM item');
  t.assert.equal(row.n, 0);
});
```

Step 2 of the disposal differs for each driver:

- `Mysql`: it destroys each connection that is checked out now, then ends the pool, and waits until the server has closed the socket of each connection (`end`). `destroy()` comes first, because an ended pool of mysql2 keeps a destroyed connection and waits behind its running statement. MySQL ends a session that waits in `GET_LOCK` within about 1 s of the client's goodbye, and one in `SLEEP()` within 5 s.
- `Mariadb`: it ends the session of each connection that is checked out now with `KILL CONNECTION`, on a connection of its own, and waits until each of them has seen the server close its socket (`end`). Then it ends the pool, which destroys the socket of each idle connection before it resolves.

A connection that the test destroyed itself is not a leak. A test that has no handle takes a pool from `mysqlPool(options)` or `mariadbPool(config)`, which give `{ pool }` and its disposal, as `postgresPool` does.

The fixture's own pools and connections have a connect limit of 10 s, the MariaDB server's own `connect_timeout`: the pools of a handle, the pool of `mariadbPool(config)` and the connection of the `KILL CONNECTION`. The `connectionString` of a `Mariadb` handle carries the same limit as the driver's URL option, `mariadb://…/<database>?connectTimeout=10000`, so a client of the test that connects with it waits 10 s too. A `connectTimeout` in the options or the config wins. The `mariadb` driver's default, 1000 ms, fits a server on the same host: it times the whole handshake, not only the socket, and over an `ssh://` engine the handshake costs about three round trips of the link (the SSH channel, the greeting and the authentication). There, about 3 in 100 connects took longer than 1 s (#6194). `mysql2` already waits 10 s by default, so `Mysql` sets no limit, and its connection string has no query.

#### SQL Server

A `SqlServer` handle gives `config`, the connection options of its database: `server`, `port`, `user`, `password`, `database` and `options: { encrypt: false, trustServerCertificate: true }`. `new MssqlDataSource(database.config)` of `@zukhruf/sql` and `new sql.ConnectionPool(database.config)` of `mssql` take it as it is ([ADR 0052](./docs/adr/0052-a-sql-server-keeps-a-stock-of-databases-made-ahead-and-database-takes-one-by-a-rename.md)). The test owns each client it builds: declare it after the handle, so `await using` closes it before the handle's disposal drops the database.

```ts
import { MssqlDataSource } from '@zukhruf/sql/mssql';
import { SqlServer } from '@zukhruf/testing/sqlserver';

const sqlServer = new SqlServer({ environment: process.env });

test('counts the items', async (t) => {
  await using database = await sqlServer.database();
  await using source = new MssqlDataSource({
    ...database.config,
    pool: { max: 2 },
  });
  await source.query('CREATE TABLE item (id int)', {});
  const [row] = await source.query('SELECT COUNT(*) AS n FROM item', {});
  t.assert.equal(row?.['n'], 0);
});
```

The disposal drops the database through `mssql`: `SET SINGLE_USER WITH ROLLBACK IMMEDIATE`, then `DROP DATABASE`. A session that the test left open in it ends then, and the drop takes about 3 s more. A server that is gone or stopped took its databases with it, so that drop resolves. Only the reaper of a dead process drops with `sqlcmd` in the server.

A shared server keeps a stock of empty databases made ahead, and `database()` takes one with a rename instead of a CREATE DATABASE: about 2 ms of server work, where a CREATE waited 7 to 10 s at p95 in a burst of 60 tests. When another session renamed the same database first, or is in it, the take tries the next one. After each `database()`, its process refills the stock in the background, one database at a time; the test does not wait for it. The stock holds a quarter of the databases that the data directory holds, 16 MB each: 120 on a 64 GB engine, 32 on the 2 GiB floor. Each database has `READ_COMMITTED_SNAPSHOT` and `ALLOW_SNAPSHOT_ISOLATION` on, as an Azure SQL Database has, and AUTO_CLOSE off. A refill that fails emits the process warning `ZUKHRUF_TESTING_SQLSERVER_STOCK_REFILL`, and the next take refills the stock.

When the stock is empty, `database()` creates its database. Each CREATE DATABASE of `SqlServer`, and each make of the stock, first takes an application lock in master (`sp_getapplock`, owned by its session, with no time limit), so the creates of one server wait for each other there, and only one at a time waits for the exclusive lock on `model`. The readiness takes the same lock when `model` still lacks `READ_COMMITTED_SNAPSHOT` or `ALLOW_SNAPSHOT_ISOLATION`, and checks again under it before its `ALTER DATABASE model`: a CREATE locks `model`, and an ALTER that meets it fails with 5061, then 5069. SQL Server fails a CREATE that waits about 20 s for that lock with error 1807, and a starved server's queue of creates can take longer than that ([ADR 0044](./docs/adr/0044-the-create-database-statements-of-a-sql-server-wait-for-each-other-on-an-application-lock-in-master.md)). The create then turns AUTO_CLOSE off (#7143). When a statement fails, `database()` rejects with the first error of the batch, such as 1807 "Could not obtain exclusive lock on database 'model'", not with SQL Server's summary that follows it (#7297).

A connection to master that fails after the server was ready, in `start()` or `database()`, rejects with the state of the container and the last 100 lines of its output. The `cause` of the error is the error of the connection, such as mssql's `ConnectionError`:

```text
A connection to container be70d49cdb1b… failed. The container exited with code 137. The last lines of its output:
2026-12-03 19:33:42.45 spid62      Parallel redo is shutdown for database 'testdb' with worker pool size [2].
```

A container that runs says "The container is running." The engine removes a shared server when it stops, so the error of a shared server that stopped says only "The engine removed the container." ([ADR 0046](./docs/adr/0046-a-connection-to-a-sql-server-that-fails-after-its-readiness-rejects-with-the-state-and-the-last-lines-of-the-output-of-its-container.md)).

##### Log in as a user with only some permissions

`database.login()` creates a login of the server for the test, with a user of the same name in the handle's database that has no permission. It gives `user`, `password` and `config`, the database's `config` with the login's user and password. The test grants what it needs over its own connection of `database.config`, with `quoteIdentifier(login.user)` of `@zukhruf/sql`, then connects with `login.config` ([ADR 0054](./docs/adr/0054-a-sql-server-database-creates-a-login-with-no-permission-and-the-logins-disposal-ends-its-sessions-before-it-drops-it.md)):

```ts
import { MssqlDataSource } from '@zukhruf/sql/mssql';
import { quoteIdentifier } from '@zukhruf/sql/sqlserver';
import { SqlServer } from '@zukhruf/testing/sqlserver';

const sqlServer = new SqlServer({ environment: process.env });

test('a reader reads the items', async (t) => {
  await using database = await sqlServer.database();
  await using owner = new MssqlDataSource(database.config);
  await owner.query('CREATE TABLE dbo.item (id int)', {});
  await using login = await database.login();
  await owner.query(
    `GRANT SELECT ON OBJECT::dbo.item TO ${quoteIdentifier(login.user)}`,
    {},
  );
  await using reader = new MssqlDataSource(login.config);
  t.assert.deepEqual(await reader.query('SELECT id FROM dbo.item', {}), []);
});
```

To run an app as the owner of this one database and not as `sa` of the shared server, add the login to `db_owner`. The app can then create its tables and schemas, and it cannot reach the database of another test:

```ts
await owner.query(
  `ALTER ROLE db_owner ADD MEMBER ${quoteIdentifier(login.user)}`,
  {},
);
```

Each call gives a new login with a new name and password, created with `CHECK_POLICY = OFF`. The disposal disables the login, ends each of its sessions and waits until they are gone, then drops the user and the login: a login belongs to the server, so the drop of the database does not take it with it. A user that owns something in the database, such as a schema that the app created, stays until the drop of the database. A login whose database was dropped first is dropped too; that drop already ended its sessions in the database. A second disposal does nothing. Before it creates the login, `login()` of a database of `database()` records an undo step on the engine, and the disposal ends the step after the drop: when a test process dies before the disposal, its reaper drops the login (see [What goes when a test process ends](#what-goes-when-a-test-process-ends), #7869). A login of a dedicated server of `start()` has no step: the reaper removes the server, and the login with it.

##### SQL Server has Full-Text Search

Microsoft's images have no Full-Text Search, so `CONTAINSTABLE` and `FREETEXTTABLE` fail on them. `SqlServer` runs an image that it builds on the engine: SQL Server 2025 CU11 by digest, with the package `mssql-server-fts` of its version ([ADR 0027](./docs/adr/0027-a-sql-server-with-full-text-search-runs-an-image-that-the-fixture-builds-on-the-engine-from-the-plain-image.md), [ADR 0051](./docs/adr/0051-a-sql-server-runs-one-image-sql-server-2025-cu11-by-digest-with-full-text-search-as-express.md)). The server keeps `VECTOR` and `VECTOR_DISTANCE`.

```ts
import sql from 'mssql';

import { SqlServer } from '@zukhruf/testing/sqlserver';

const sqlServer = new SqlServer({ environment: process.env });

test('finds a passage by a word', async (t) => {
  await using database = await sqlServer.database();
  const pool = await new sql.ConnectionPool(database.config).connect();
  await using _closing = { [Symbol.asyncDispose]: () => pool.close() };
  await pool.request().batch(`
    CREATE TABLE passage (id int NOT NULL CONSTRAINT pk_passage PRIMARY KEY, body nvarchar(200));
    INSERT INTO passage VALUES (1, N'The lease ends when the holder exits');
    CREATE FULLTEXT CATALOG passage_catalog AS DEFAULT;
    CREATE FULLTEXT INDEX ON passage (body) KEY INDEX pk_passage WITH CHANGE_TRACKING AUTO;
  `);
  // Wait until OBJECTPROPERTYEX(OBJECT_ID('passage'), 'TableFulltextPopulateStatus') is 0.
  const { recordset } = await pool
    .request()
    .query(`SELECT [KEY], RANK FROM CONTAINSTABLE(passage, body, N'"lease"')`);
  t.assert.equal(recordset.length, 1);
});
```

- **The tag is the hash of the Dockerfile.** The built image is `zukhruf-testing-sqlserver-fts:<hash>`, where the hash is the first 12 hex digits of the SHA-256 of `sqlserver-full-text-search.image/Dockerfile`. The Dockerfile names its base by digest, so a new digest gets a new tag, and with it a shared server of its own. The handle's `image` is that tag.
- **The first acquisition on an engine builds it.** When the engine has no image of the tag, the fixture pulls the base for `linux/amd64` and builds the Dockerfile; an engine that has the tag gets no registry call. The build takes a few minutes, also in the time limit of the first test. It downloads the package from `packages.microsoft.com`, so the engine needs network access. One test process builds it, and the others wait for that build. The images stay on the engine, as a pulled image does.
- **A build that fails rejects with `BuildFailedError`** of `@zukhruf/docker`. Its `vertex` is the step that failed and its `output` is the output of that step, for example the `apt-get download` of the package.
- **The readiness includes Full-Text Search.** When `FULLTEXTSERVICEPROPERTY('IsFullTextInstalled')` is not 1, the acquisition fails at once with the image in the message.
- **A CI can build it ahead.** Build `dist/databases/sqlserver-full-text-search.image/Dockerfile` with the cache of the CI and load the image under that tag: the fixture then builds nothing. On GitHub Actions, `JanuaryLabs/zukhruf/.github/actions/sqlserver-image@main` does it for the installed `@zukhruf/testing`.
- **The test waits for its population.** A full-text index fills in the background. Read `OBJECTPROPERTYEX(OBJECT_ID('<table>'), 'TableFulltextPopulateStatus')` until it is 0, with `waitFor` (see [Waiting](#waiting)).

##### Skip a claim where SQL Server runs under emulation

Microsoft builds SQL Server only for `linux/amd64`, and it does not support SQL Server under emulation, such as QEMU or Rosetta 2 on an arm64 Mac. SQL Server 2025, the server of `SqlServer`, crashes at start there about once in 41 starts (lsass, errno 11; #5469). `SqlServer.emulation({ environment })` asks the engine that `environment` selects for its architecture. It gives `false` when the engine runs amd64 itself, else the reason: the engine's architecture and the image's platform. Pass it as the `skip` option of a test that holds only where amd64 is native, as on CI:

```ts
import { SqlServer } from '@zukhruf/testing/sqlserver';

const emulation = await SqlServer.emulation({ environment: process.env });

test(
  'a 2025 server sorts by VECTOR_DISTANCE',
  { skip: emulation },
  async () => {
    // …
  },
);
```

On an arm64 Mac the test reports `# the engine runs aarch64 and emulates the linux/amd64 of SQL Server, which Microsoft does not support`. Run such a test natively before a commit, on an amd64 engine: `DOCKER_CONTEXT=<amd64 context>` on the command. The probe reads no variable of its own, so no environment turns a test into a skip.

Install the driver of the area next to this package: `pg` for `postgres`, `mysql2` for `mysql`, `mariadb` for `mariadb`, and `mssql` for `sqlserver`. Each is an optional peer dependency.

## Streams

An HTTP server for a test is `HttpServer` of [`@zukhruf/net/http`](../net/README.md#serve-http).

`StreamHarness` gives a controlled producer, `source<T>()`, with `enqueue`, `close`, `error` and a read-only `state`, and a disposable `reader(stream)` that locks a stream without reading ahead. `collectUntilError()` returns the remaining chunks and either `completed` or `errored` with the error.

## Waiting

`waitFor(check, { signal, interval })` calls `check` until it returns without an error, and resolves with its value. `check` can be async. The signal is the limit of the wait: pass `t.signal`, so the test's own timeout ends it, and the test has no number of its own. When the signal aborts, also during a check, the wait stops its timer and rejects with `signal.reason`, with the last error of `check` as its `cause`. When the limit of a test cuts its wait, the report of the test also shows that last error, with its diff and its stack. The interval is 50 ms by default. The waits run on real time, so a test that moves a fake clock does not move them, and the check can read that clock's timers.

```ts
await waitFor(() => assert.equal(clock.countTimers(), 1), { signal: t.signal });
```

Wait for an event when one exists; `waitFor` is for a fact that only a read shows. Precedent: vitest `vi.waitFor` and Testing Library `waitFor` also retry while the check throws, and keep its last error. They take a timeout; `waitFor` takes a signal. Node's `t.waitFor` takes no signal.

A wait for an event in a test is `untilAborted(promise, t.signal)` of `@zukhruf/async`, and an operation that accepts an `AbortSignal` gets `t.signal`. A test sets no number of its own. `AbortSignal.timeout(ms)` sets one, and `tests/no-own-wait-limit` of `@zukhruf/eslint` reports it in a test, as it reports `t.waitFor`. `t.signal` aborts only when the runner has a test limit, so a direct `node --test` run needs `--test-timeout=<ms>` (the nx test target sets 300000). Then a hung wait ends.

`retryUntilReady(fn, options)` retries `fn` until it stops throwing, every 250 ms for at most 30 seconds by default. It takes every p-retry option. It is for readiness where no test context exists, such as the wait strategy of a server that writes no ready line. A test that polls an assertion uses `waitFor(check, { signal: t.signal })`, and `tests/no-assert-in-retry-until-ready` of `@zukhruf/eslint` reports a `retryUntilReady` call that polls one.

## Step a test's clock

`new TestClock(t, now)` gives a test a fake clock that moves only when the test steps it. Before each move, and after each timer that a move fires, the clock settles: it waits until each attached target is idle. Give the clock to the code under test through that code's clock port, as root [ADR 0004](../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md) says. The model is pg-boss's `TestClock` ([ADR 0056](./docs/adr/0056-a-test-clock-moves-only-when-its-test-steps-it-and-settles-its-attached-targets-before-each-move.md), [the API on paper](./docs/design/test-clock.md)).

```ts
import { TestClock } from '@zukhruf/testing/clock';

test('a watch reads the feed again once its failed read is due', async (t) => {
  await using clock = new TestClock(t, Date.UTC(2026, 0, 1));
  const feedAsked: number[] = [];
  // … the feed's handler records feedAsked.push(clock.Date.now()) …
  // The crawler attaches its visits in flight: each step waits for them.
  const watch = ingestion.watch({ clock, signal: t.signal });

  await clock.until(watch.next());
  const failedAt = clock.Date.now();
  const next = watch.next();
  await clock.tick(1_999);
  assert.deepEqual(
    feedAsked.filter((at) => at > failedAt),
    [],
  );
  await clock.until(next);
});
```

| Step               | Settles first | Moves                                                   | Fires                                      |
| ------------------ | ------------- | ------------------------------------------------------- | ------------------------------------------ |
| `tick(ms)`         | yes           | the wall time and the monotonic time by `ms`            | each timer due on the way, at its own time |
| `next()`           | yes           | to the earliest armed timer; resolves `false` with none | that one timer                             |
| `until(promise)`   | yes           | from timer to timer until the promise settles           | one timer at a time                        |
| `setSystemTime(t)` | yes           | the wall time only                                      | nothing                                    |

- **Settle** is one real `setImmediate`, then `idle()` of each attached target, again and again until no target had to wait in one pass. A step settles again after each timer it fires, so a timer that a callback arms before the end of a `tick` fires in the same step.
- **`attach({ idle })`** adds a target: the code that does the work counts its own work and gives the clock its `idle()`, which resolves `true` when it had to wait and `false` when it was quiet. The returned handle removes it. `TestClock` is an `AttachableClock` of `@zukhruf/async`, so a library checks `isAttachable(clock)` and attaches. A test attaches a target for the work of its own fakes, such as a child process it started.
- **Work that no target counts is not waited for.** A step can fire the next timer while such work is in flight. Attach it, or await it before the step.
- **`until(promise)` rejects with `DeadlockError`** when the promise is still pending after a settle and no timer is armed: no step can settle it.
- **Two timers due at the same instant** fire in the order they were armed, with a settle between them. A wait shorter than 1 ms lasts 1 ms, and a fraction rounds up.
- **A timer's callback runs in the async context that armed it.** Thus `Msw` answers its requests with the interceptions of the same test.
- **A callback that throws rejects the step.** The clock stays at that timer's time, and the other timers stay armed.
- **One step at a time.** A step that starts while another one runs rejects.
- **Create the clock first in the test**, so `await using` disposes it last, after each host that attached a target. The disposal drops the armed timers and settles once more, for at most 100 ms of real time. It rejects with `PendingWorkError` when a target did not become idle, or when a step was still in progress.
- **When the test's signal aborts**, as at a timeout, the clock stops, a step in progress rejects with the signal's reason, and the clock writes a diagnostic, because a timed-out test never runs its disposers:

```
TestClock stopped at 61000 ms during tick(60000): attached target 1 had not settled for 4812 ms; 3 timers armed, the next at 62000 ms
```

```
PendingWorkError: The test ended with 1 piece of work that held its TestClock:
  attached target 1, pending 100 ms
```

The clock replaces no global: code that reads `Date.now()` or `setTimeout` from `globalThis` stays on real time.

| Concept                               | Other systems                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| The test steps time; targets settle   | pg-boss `TestClock` (`tick`, `attach({ idle })`)                                          |
| Move to the next timer                | sinon `nextAsync`, `runAllAsync`                                                          |
| A pending promise with no timer armed | Go [`testing/synctest`](https://pkg.go.dev/testing/synctest) fails the test as a deadlock |

## Temporary directories

A test makes its temporary directory with `TemporaryFiles` of [`@zukhruf/fs`](../fs/README.md#make-a-temporary-directory), the same class that production code uses.

## Environment variables

A test does not change `process.env`. Tests in one file can run at the same time, and `process.env` is one object for the whole process. Thus a value that one test sets is also the value of the other tests. [ADR 0009](./docs/adr/0009-a-test-never-changes-the-environment-of-its-process.md) records this decision.

Give the environment, or the value, to the code under test. `new Postgres({ environment })` takes the environment in this way ([ADR 0007](./docs/adr/0007-a-database-fixture-takes-the-environment.md)). Give a time zone as the `timeZone` of `Intl.DateTimeFormat`. Give a home directory as a parameter. Do not read it from `os.homedir()` in the test.

A child process gets its own environment when it starts. Give the values to the child as `env`:

```ts
import { spawn } from 'node:child_process';

spawn(command, args, { env: { ...process.env, REGION: 'eu-west-1' } });
```

To put a directory first on the `PATH` of a child, join it with `path.delimiter`, which is `:` on Unix and `;` on Windows. Remove an unset `PATH` before the join. On Unix, an empty entry is the current directory:

```ts
import path from 'node:path';

spawn(command, args, {
  env: {
    ...process.env,
    PATH: [binDirectory, process.env.PATH].filter(Boolean).join(path.delimiter),
  },
});
```

## Preloads

A package can have optional peer dependencies. A project that does not use a part of the package does not install the peer of that part. This repository installs each peer. Thus a wrong import of a peer stays green here, and fails only in the project of a consumer.

`notInstalled(...packages)` makes installed packages look not installed, in one child process. Give its result to the `--import` flag of the child, then import your module in the child. The hook changes the resolution of the whole process, and the test process needs the packages. Thus the check runs in a child.

```ts
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { notInstalled } from '@zukhruf/testing/preload';

test('the streams area loads without msw', async () => {
  await promisify(execFile)(process.execPath, [
    '--import',
    notInstalled('msw'),
    '--input-type=module',
    '--eval',
    "await import('@zukhruf/testing/streams');",
  ]);
});
```

`notInstalled` returns the URL of a preload: a file of this package that Node.js runs before the entry point of the child. The query of the URL holds the names. The preload adds a `resolve` hook with `registerHooks` of `node:module`. The hook stops each specifier that is a name, or that starts with a name and `/`. Thus `notInstalled('msw')` also stops `msw/node`, and it does not stop `ms`. The hook gives each other specifier to the next hook. It stops a name for each importer, also for an installed package that depends on it: msw requires `ms`, so `notInstalled('ms')` also stops msw.

The hook throws the error that Node.js throws for a package that is not installed:

| Call                  | Error                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `import('msw/node')`  | `Cannot find package 'msw' imported from <path of the importer>`, `ERR_MODULE_NOT_FOUND` |
| `require('msw/node')` | `Cannot find module 'msw/node'`, `MODULE_NOT_FOUND`                                      |

Thus code that reads `error.code` to find a peer that is not installed takes the same path as in the project of a consumer. The error of `require` has only the first line of the message of Node.js. It has no require stack, because the hook knows only the importer.

To use more preloads, give one `--import` flag for each. Node.js runs them in order, and each hook gives the specifiers that it does not stop to the hook before it:

```ts
await promisify(execFile)(process.execPath, [
  '--import',
  notInstalled('typescript'),
  '--import',
  notInstalled('@typescript/native'),
  '--import',
  yourOwnPreload,
  entry,
]);
```

In `NODE_OPTIONS`, as `` `--import=${notInstalled('msw')}` ``, the preload also runs in each Node.js process that the child starts with its environment.

A call with no name does not compile. [ADR 0018](./docs/adr/0018-a-preload-is-a-file-of-the-package-and-its-url-gives-its-settings.md) records this design.

## Intercepted requests

`new Msw().intercept(...handlers)` adds the handlers to the msw network of this process, and returns an interception. The handle has `server`, `requests`, `preload` and `cleanup`. Disposal removes the handlers, and then waits until the client has closed each connection that the close closed. The disposal of the last open interception of the process first waits until each socket of the process that is connecting has connected or closed, so a request that starts in the same turn gets its answer or its error ([ADR 0057](./docs/adr/0057-the-last-interceptions-disposal-waits-until-each-socket-of-the-process-has-connected-or-closed.md)). Write `await using`, or `await interception.cleanup()`: the handle has no `Symbol.dispose`, so `using` does not compile.

```ts
import { HttpResponse, http } from 'msw';

import { Msw } from '@zukhruf/testing/msw';

const msw = new Msw();

test('sends the token', async (t) => {
  await using interception = msw.intercept(
    http.get('https://api.example.com/user', () =>
      HttpResponse.json({ id: 1 }),
    ),
  );
  await fetchUser('token');
  t.assert.equal(
    interception.requests[0].headers.get('authorization'),
    'Bearer token',
  );
});
```

An interception is always strict: the network fails each request that no handler answers, with `onUnhandledFrame: 'error'`. A request that no handler answers fails: `fetch` rejects, and the cause is the msw error "Cannot bypass a request when using the "error" strategy". msw also prints the method and the URL of the request. There is no option for a different strategy. The network sees each HTTP client of the process: `fetch`, `http.request`, npm undici and a raw `node:net` socket (`HttpRequestInterceptor` of `@mswjs/interceptors`).

An HTTP request over a Unix socket or a Windows named pipe, such as a request of the Docker fixtures of this package to the engine, gets the URL `http://localhost/` in msw. Thus each request to the origin `http://localhost` (port 80 only) passes through to its socket before the handlers of the test, and `requests` and `server.events` do not record it. In a test that opened an interception, a request to another port of `localhost`, such as the port of an `HttpServer` of `@zukhruf/net/http`, still needs a handler ([ADR 0029](./docs/adr/0029-the-interceptions-of-a-process-share-one-msw-network-over-the-socket-interceptor-and-each-connection-to-an-address-that-is-not-a-loopback-address-fails.md), amendment for #5555).

`requests` holds a clone of each request of its scope while it is open, in the order of arrival: the requests of the test that opened it, as the paragraph on two interceptions below says. A clone keeps its body, so the test can read the body after a handler read the original.

`server` holds the handlers and the events of the interception (type `MswServer`): `use`, `resetHandlers`, `restoreHandlers`, `listHandlers` and `events` of an msw network. Use `interception.server.use(...handlers)` to add handlers for a part of the test.

Two interceptions can be open at the same time, such as the interception of a helper and the interception of a test. The network asks the handlers of the newer interception first, and then the handlers of the older one. Each open interception records each request. When one interception closes, the others still answer. This holds for the interceptions of one test. Tests that run at the same time, as the test runner of `@zukhruf/nx` runs the tests of a file, do not share them: an interception answers and records only the requests of the async context that opened it, and of each context that the test starts after the call. A request from a context made before any interception, such as a server that the test started first, gets every open interception. A request of a test whose own interceptions are all closed reaches the network. A request to a loopback host (`localhost`, `127.0.0.0/8` or `::1`) from a context that opened no interception passes through, and no interception records it. So does a request to the `host` and `port` of a server that a `DockerTestbed` of the process serves or reuses, such as a server at the address of an SSH engine's host (#7333). Thus a test that opens no interception reaches its own local server while another test has one open (#6881, #7116, [ADR 0029](./docs/adr/0029-the-interceptions-of-a-process-share-one-msw-network-over-the-socket-interceptor-and-each-connection-to-an-address-that-is-not-a-loopback-address-fails.md)).

From the first interception on, each connection of the process to an address that is not a loopback address fails with `ERR_IP_BLOCKED` before a byte leaves, also after the disposal. This covers a connection that msw passes through: a passthrough handler for a real host, a socket that reads first, a request that msw cannot parse, and a request that starts in the same turn as the disposal. The disposal then rejects with `NetConnectNotAllowedError` (code `ENETUNREACH`), whose message names each refused address and port: `Disallowed net connect for "192.0.2.1:80"`. A connection to the `host` and `port` of a server that a `DockerTestbed` of the process serves or reuses gets through, such as a database at the address of an SSH engine's host; another port of that address fails, and so does the port of a dedicated server after its disposal. A test that needs a real host runs in another process. A mock for a URL whose host is a public IP address fails too: use a host name.

An interception also receives the requests to a local server, such as an `HttpServer` of the same test. To send them to that server, give a handler for the origin of that server. The handler passes each of its requests through:

```ts
import { http, passthrough } from 'msw';

import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';

await using local = await new HttpServer(handler).serve(new TcpEndpoint());
await using interception = msw.intercept(
  http.all(`${local.origin}/*`, () => passthrough()),
  http.get('https://api.example.com/user', () => HttpResponse.json({ id: 1 })),
);
```

Do not use a catch-all handler, such as `http.all('*', …)`, that returns nothing for some requests. msw then sends each of those requests to the network, and the strict strategy has no effect. msw 3.0.2 does this.

`fetch` keeps each connection in its pool and clears the timer of the connection only when the connection emits `close`. In a test that fakes `setTimeout` with `t.mock.timers`, that timer comes from the fake. If the clear runs after node:test resets the fake timers, Node 26 removes a timer of the next test that fakes them. Thus the disposal that stops the network settles only after each connection that it closed has emitted `close` ([ADR 0028](./docs/adr/0028-an-interceptions-disposal-waits-until-the-client-has-closed-each-connection-that-the-server-closed.md)). It does not close a connection whose last exchange passed through: the local server closes that one.

### Intercept the requests of a child process

The network of an interception sees only the requests of the test process. A test that starts the app in a Node.js child process gives the child `interception.preload` with `--import`. The preload sends each HTTP request of the child to the interception: `fetch`, `node:http`, `node:https` and npm undici.

```ts
import { HttpResponse, http } from 'msw';

import { Command } from '@zukhruf/process';
import { Msw } from '@zukhruf/testing/msw';

test('the app sends the token', async (t) => {
  await using interception = new Msw().intercept(
    http.get('https://api.example.com/user', () =>
      HttpResponse.json({ id: 1 }),
    ),
  );
  const run = await new Command(
    process.execPath,
    ['--import', interception.preload.href, 'app.ts'],
    { env: process.env, clock: globalThis },
  ).run();
  t.assert.equal(run.exitCode, 0);
  t.assert.equal(
    interception.requests[0].headers.get('authorization'),
    'Bearer token',
  );
});
```

- Only the handlers of this interception answer a request of the child. Another interception that is open at the same time does not answer it.
- `requests` and `server.events` record each request of the child, as they record a request of the test.
- The interception is strict for the child too. A request of the child that no handler answers fails in the child with a network error (`fetch` rejects with `TypeError: fetch failed`). The test process prints the msw error and emits `request:unhandled`.
- The network error does not depend on the global `Response` class of the child. A child that replaces it, as `@hono/node-server` does, gets the same network error.
- A child that aborts a request ends its channel request. The handler gets the abort in the signal of its request, also when it never answers.
- A handler that throws also fails the request of the child with a network error. In the test process, the same handler gives a 500 response.
- The child gets the body of a response chunk by chunk, as the handler writes it. Thus a stream of server-sent events reaches the child event by event.
- After the disposal of the interception, each request of the child fails with a network error. The disposal closes each connection of the channel, also one that still streams a body.
- The child gets no WebSocket connection: each one gets an `error` event and then closes with code 1011.
- The guard of this process does not reach the child. A passthrough handler sends a request of the child to the network from the child.
- The preload URL holds the path of a socket and a token. Give it to one child, or put `--import=<preload URL>` in `NODE_OPTIONS` to reach each Node.js process that the child starts with its environment.

The preload sends each request over a Unix socket (a named pipe on Windows) of the interception, as an HTTP request ([ADR 0058](./docs/adr/0058-an-interception-gives-a-child-process-a-preload-that-sends-each-request-of-the-child-to-the-interception.md)).

The driver is msw 3 (`msw ^3.0.7`, with its experimental `msw/experimental` API) and `@mswjs/interceptors` `^0.45.12`. msw needs Node.js 22.12 or later. Install both next to this package.

## Sign a user in with a test OIDC issuer

`OidcIssuer` runs an OAuth 2.1 and OpenID Connect issuer in a container: panva's [oidc-provider](https://github.com/panva/node-oidc-provider) 9.16.2, in an image that the area builds on the engine from files of the package, tagged by their hash ([ADR 0059](./docs/adr/0059-a-test-oidc-issuer-is-oidc-provider-in-an-image-of-the-package-and-each-origin-that-a-request-reaches-is-an-issuer.md)). Client ID Metadata Documents (CIMD) are on and dynamic client registration is off; each access token is an RFC 9068 JWT (`typ: at+jwt`, RS256) whose `aud` is one RFC 8707 resource and that carries `azp`; any email signs in: through `login_hint` with no page, or, for a request with no `login_hint`, through a sign-in page with one email field, as a browser of a real client such as Claude Code meets a production authorization server's page. Each start makes a fresh RSA key, whose kid is its RFC 7638 thumbprint.

```ts
import { test } from 'node:test';

import { OidcIssuer } from '@zukhruf/testing/oidc';

test('a signed-in user reads their profile', async (t) => {
  const resource = 'https://api.test/mcp';
  await using issuer = await new OidcIssuer({ environment: process.env }).start(
    {
      resources: [
        { resource, scopes: ['openid', 'email'], identityClaims: ['email'] },
      ],
    },
    { signal: t.signal },
  );
  const { accessToken } = await issuer.signIn(
    { email: 'someone@example.com', resource },
    { signal: t.signal },
  );
  // accessToken: iss = issuer.url, aud = resource, azp = client_id = issuer.client('test'),
  // sub = email = 'someone@example.com', scope 'openid email', exp = iat + 3600
});
```

- **The issuer is the origin a request reached.** The image keeps one oidc-provider `Provider` for each origin, on one key, so a token's `iss` is the origin its client used: `issuer.url` (the published port) from the test process, `http://issuer:8080/` for a service on a compose network, and `https://issuer:8443/` for a [secure one](#serve-the-issuer-over-https). One issuer serves at most 32 origins; a request from one more answers 421 with an `invalid_request` that names the cap. The container's own origin, `http://127.0.0.1:8080`, which its healthcheck reaches, is one more issuer outside the cap.
- **The client documents.** The issuer serves each client document of the settings at `https://localhost:8443/clients/<name>`, as a native client whose loopback redirect URIs match on any port; by default one, `test`, that redirects to `http://127.0.0.1/callback` and `http://localhost/callback`. Its own fetch trusts only the certificate of that listener. Any other client_id is fetched with oidc-provider's guard against private addresses on, and an `http` client_id is refused.
- **A client that drives the flow itself**, such as the MCP SDK, gives its authorization URL to `authorize(url, { email, fetch, signal })`, which adds `login_hint`, follows the issuer's redirects with their cookies, and gives the redirect to the client's `redirect_uri`, with `code`, `state` and `iss`.
- **A client in a browser**, such as Claude Code, sends no `login_hint`: the issuer answers its authorization request with the sign-in page, and the form's POST signs that email in and redirects to the client's `redirect_uri`. An empty email gets the page again, with 400.
- **A token that a verifier must refuse.** `issuer.issueToken(claims, { signal })` signs exactly `claims` with the issuer's key and kid, through a test-only route of the image: an expired `exp`, a wrong `iss` or `aud`, a missing `azp`.

### Run the issuer in a compose file

A compose file builds the image from the folder that the package ships, with no registry, and holds the settings itself. `OIDC_ISSUER_CONFIG` is the JSON of the settings, and only `resources` is required:

```yaml
services:
  issuer:
    build: node_modules/@zukhruf/testing/dist/oidc/issuer.image
    environment:
      OIDC_ISSUER_CONFIG: >-
        {
          "resources": [{
            "resource": "http://127.0.0.1:3000/mcp",
            "scopes": ["openid", "email"],
            "identityClaims": ["email"]
          }]
        }
    ports: ['127.0.0.1:4100:8080']
  server:
    build: .
    depends_on:
      issuer:
        condition: service_healthy
```

- **The image fills the other settings.** With no `clients`, the issuer serves the client document `test`. With `"clients": []` it serves none, for a client that has its own document, such as Claude Code. An access token lives 3600 seconds unless `accessTokenTtlSeconds` says otherwise, and a resource with no `identityClaims` adds no account claim to its tokens.
- **Settings with no `resources` stop the container**, with an error that names `OIDC_ISSUER_CONFIG` and `resources`.
- **The service is healthy when it serves discovery.** The image declares a `HEALTHCHECK`, which runs every 500 ms until the first success, so `docker compose up --wait` and `condition: service_healthy` wait for it. The service listens on 8080 and logs `{"event":"issuer.ready",…}` when it is ready.

A program that writes its compose file, or starts the container itself, takes the service from `await issuer.service(settings, { signal })`. It gives `image`, the tag of the image on the engine, which it builds unless the engine has it, and `environment`, `{ OIDC_ISSUER_CONFIG }` with the settings as you gave them. `start()` runs the same service.

### Serve the issuer over https

Some clients refuse an issuer on plain http: the MCP SDK sends a token request over http only to a loopback name. `secureService(name, settings, { signal })` gives an issuer that only https reaches, at `https://<name>:8443/`, where `name` is the name of its service on the network. Give the certificate to each client of the issuer:

```ts
const secure = await new OidcIssuer({
  environment: process.env,
}).secureService('issuer', { resources });

const compose = {
  configs: { 'issuer-certificate': { content: secure.certificate } },
  services: {
    issuer: { image: secure.image, environment: secure.environment },
    api: {
      image: 'my-api',
      configs: [{ source: 'issuer-certificate', target: '/issuer.pem' }],
      environment: {
        OAUTH_ISSUER: secure.url.href,
        NODE_EXTRA_CA_CERTS: '/issuer.pem',
      },
      depends_on: { issuer: { condition: 'service_healthy' } },
    },
  },
};
```

- **Node.js and Bun read `NODE_EXTRA_CA_CERTS` only as a process starts.** A test process that already runs trusts it with `tls.setDefaultCACertificates([...tls.getCACertificates('default'), secure.certificate])` of `node:tls`, which both have, and its `fetch` then reaches the issuer. One process can trust the certificates of several secure services.
- **The certificate is self-signed, for `name` and localhost.** Each call makes a new one, valid for 365 days from one hour in the past. A client that reaches the issuer by another name refuses it.
- **Only https faces the network.** Port 8080 listens on the container's loopback, for the healthcheck, so another container cannot connect to it.
- **The private key is in `environment`**, as `OIDC_ISSUER_TLS`, beside the settings. The key protects a test issuer only.

## Run promptfoo in a folder

A test of promptfoo code, such as an assertion, a provider or an extension, runs the promptfoo CLI of the project. `PromptfooFolder.create({ files, environment })` writes the files into a new temporary folder. `run(args)` runs `promptfoo <args>` in the folder. `eval(args)` runs `promptfoo eval -c promptfooconfig.ts --no-cache --no-table --no-progress-bar -o out.json` with the args after these flags, and gives the `results` of `out.json`. The commands run one after the other in the same folder, as the commands of Go's [testscript](https://pkg.go.dev/github.com/rogpeppe/go-internal/testscript) run in `$WORK`. Thus `eval --retry-errors` and `export eval latest` read the database of the eval before them.

```ts
import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

test('a retry runs the error rows again', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'package.json': '{"type":"module"}',
      'promptfooconfig.ts': config,
      'provider.ts': provider,
    },
  });

  const summary = await folder.eval(['--repeat', '2'], { signal: t.signal });
  await folder.run(['eval', '--retry-errors'], { signal: t.signal });
  await folder.run(['export', 'eval', 'latest', '--output', 'retried.json'], {
    signal: t.signal,
  });
  const retried = JSON.parse(await folder.read('retried.json'));
});
```

- The environment of each run has only these values: the `NODE_OPTIONS` of `environment`, when it has one, `HOME` is the folder, `PROMPTFOO_CONFIG_DIR` is `.promptfoo` in the folder, `PROMPTFOO_DISABLE_TELEMETRY=1`, `PROMPTFOO_DISABLE_UPDATE=1`, `PROMPTFOO_DISABLE_SHARING=true` and `PROMPTFOO_PASS_RATE_THRESHOLD=0`. The `env` of `create` comes after them, so a value there replaces one of them. Thus no run writes to the `~/.promptfoo` of the user, and no API key of the test process gets to promptfoo.
- `environment` is the environment of the test process, such as `process.env`, as a database fixture takes it. The folder keeps only its `NODE_OPTIONS`, which carries the instrumentation of the test run, such as the `--import` of a mutation prover, into the code that promptfoo runs. promptfoo loads each `.ts` file through tsx, and tsx reads the file itself in a folder with no `"type"`, so a loader that `--import` gives never sees that load: give the folder a `package.json` with `"type":"module"`, as the example does, and Node loads the files. Node passes `NODE_V8_COVERAGE` to each child itself, so coverage needs nothing more ([ADR 0040](./docs/adr/0040-a-promptfoo-folder-takes-the-environment-and-passes-only-its-node-options-to-each-run.md)).
- The environment has no `PATH`, because promptfoo does not need one. Give `env: { PATH: process.env.PATH }` when a provider starts a command.
- With the pass rate threshold 0, an eval whose assertions fail exits with 0. An exit code other than 0 is an `ExitError` of `@zukhruf/process`, with the exit code and the stderr of promptfoo.
- `nodeFlags` go to node before the promptfoo bin, for example `['--import', './preload.mjs']`. A relative path is relative to the folder.
- `eval` gives the type of promptfoo, `EvaluateSummaryV3`: `results` holds the rows, and `prompts` holds the metrics of the run.
- The folder runs the promptfoo bin of the project with the node of the test process. promptfoo is an optional peer dependency.
- promptfoo runs in a child process, not through its `evaluate()` in the test process. In promptfoo 0.126.0, `evaluate()` has no retry and no export, and promptfoo reads `PROMPTFOO_CONFIG_DIR` once, when it is imported (#6628).
- The disposal removes the folder, also after a run that threw.

[src/promptfoo/promptfoo-folder.test.ts](./src/promptfoo/promptfoo-folder.test.ts) proves each item.

## Type-check a consumer of a built package

A test of the types of a package checks a small project that uses the package as a consumer does. `project({ modules, notInstalled, files })` opens the project in memory, beside the `node_modules` of the workspace, and `diagnostics()` gives each error of TypeScript as data.

```ts
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { TypeScriptConsumer } from '@zukhruf/testing/typescript';

test('the Postgres entry type-checks in a host that installs no mssql', async () => {
  await using consumer = await new TypeScriptConsumer().project({
    modules: join(import.meta.dirname, '../../../node_modules'),
    notInstalled: ['mssql', '@types/mssql'],
    files: { 'host.ts': "export * from '@zukhruf/sql/postgres';\n" },
  });

  assert.deepEqual(await consumer.diagnostics(), []);
});
```

- The compiler is TypeScript 7.1, which the project installs as `@typescript/native` (`npm:typescript@7.1.2`), an optional peer dependency.
- `modules` is the absolute path of a `node_modules`. The consumer has each package of it but those of `notInstalled`: the declarations of another package cannot find these either. A name that `modules` does not have rejects with `ENOENT`, because a misspelled name would hide nothing. A copy of a package in the `node_modules` of a workspace package's own folder stays.
- The consumer reads the built declarations, as the `types` of a package's manifest say. Build the package before the test.
- There is one configuration, and no option changes it: the defaults of TypeScript 7, which are `strict` and no `skipLibCheck`, with `declaration: true`, `exactOptionalPropertyTypes: true`, `preserveSymlinks: true`, `module: NodeNext`, `target` and `lib` `ESNext`, and the types of Node.js, so `modules` has `@types/node` ([ADR 0061](./docs/adr/0061-a-typescript-consumer-is-a-project-in-memory-that-the-api-of-typescript-7-checks-with-one-strict-configuration.md)).
- A diagnostic is `{ file, line, code, message }`, such as `{ file: 'host.ts', line: 1, code: 2307, message: "Cannot find module …" }`. An error in the declarations of a workspace package has a path such as `node_modules/@zukhruf/sql/dist/index.d.ts`.
- The errors in third-party declarations are left out. A package of the workspace is a link in `modules` to a folder of the repository that is in no `node_modules`; each other package is third-party. A path of `files` is never third-party. So a repository that installs a package from the registry gets the errors in `files`, and none in the declarations of that package.
- `diagnostics()` rejects for an error at no place, such as `TS2688` for types of Node.js that are not installed: TypeScript then did not check the files as asked.
- The disposal ends the process of the compiler. Nothing is written to disk.

[src/typescript/typescript-consumer.test.ts](./src/typescript/typescript-consumer.test.ts) proves the behavior of `notInstalled` and of the diagnostics.

## API

```ts
// @zukhruf/testing/async
interface WaitForOptions {
  signal: AbortSignal;
  interval?: number; // 50 by default
}
function waitFor<T>(
  check: () => T | PromiseLike<T>,
  { signal, interval }: WaitForOptions,
): Promise<T>;
type RetryUntilReadyOptions = import('p-retry').Options;
function retryUntilReady<T>(
  fn: (attemptNumber: number) => PromiseLike<T> | T,
  options?: RetryUntilReadyOptions,
): Promise<T>;

// @zukhruf/testing/clock
// WallClock and AttachableClock are of @zukhruf/async; TestContext of node:test, as a type only.
class TestClock implements WallClock, AttachableClock, AsyncDisposable {
  constructor(test: Pick<TestContext, 'signal' | 'diagnostic'>, now: number);
  readonly Date: { now(): number };
  readonly performance: { now(): number };
  setTimeout(callback: () => void, ms: number): object; // under 1 ms lasts 1 ms; a fraction rounds up
  clearTimeout(timer: unknown): void;
  countTimers(): number;
  attach(target: { idle?: () => Promise<boolean> }): Promise<AsyncDisposable>;
  tick(ms: number): Promise<void>;
  next(): Promise<boolean>;
  setSystemTime(now: number): Promise<void>;
  until<T>(promise: Promise<T>): Promise<T>;
  [Symbol.asyncDispose](): Promise<void>;
}
type PendingWork =
  | {
      readonly kind: 'target';
      readonly index: number;
      readonly pendingMs: number;
    }
  | {
      readonly kind: 'step';
      readonly step: 'tick' | 'next' | 'until' | 'setSystemTime';
      readonly pendingMs: number;
    };
class PendingWorkError extends Error {
  override readonly name = 'PendingWorkError';
  readonly pending: readonly PendingWork[];
}
class DeadlockError extends Error {
  override readonly name = 'DeadlockError';
  readonly fired: number;
}

// @zukhruf/testing/docker
// CancelOptions ({ signal?: AbortSignal }), Container, OwnedContainer,
// OwnedVolume, ExecResult, Docker, ContainerCreateRequest and Environment
// are of @zukhruf/docker.
interface DockerTestbedOptions {
  environment: Environment;
}
interface ServiceOptions extends CancelOptions {
  internalPort: number;
  wait?: Wait<ServiceContainer>;
  startupAttempts?: number; // 1 by default
}
type WaitStrategy<Target> = (
  target: Target,
  signal: AbortSignal,
) => Promise<void>;
interface Wait<Target> {
  until: WaitStrategy<Target>;
  timeout: number;
}
function forLogMessage(
  message: string | RegExp,
  options?: { times?: number },
): WaitStrategy<{ container: Container }>;
/** The process's client of an engine, which every testbed of the process shares (ADR 0050). */
type SharedDocker = Omit<Docker, typeof Symbol.asyncDispose>;
interface OwnerLabels {
  Labels: Record<string, string>;
}
class DockerTestbed {
  constructor({ environment }: DockerTestbedOptions);
  defaults(options?: CancelOptions): Promise<OwnerLabels>;
  client(options?: CancelOptions): Promise<SharedDocker>;
  directory(): Promise<DockerDirectory>;
  volume(): Promise<OwnedVolume>;
  start(
    body: ContainerCreateRequest,
    options?: { name?: string; wait?: Wait<{ container: Container }> },
  ): Promise<OwnedContainer>;
  serve(
    body: ContainerCreateRequest,
    options: ServiceOptions & { name?: string },
  ): Promise<DedicatedServer>;
  reuse(
    body: ContainerCreateRequest,
    options: ServiceOptions,
  ): Promise<SharedServer>;
  run(
    body: ContainerCreateRequest,
    options?: { name?: string },
  ): Promise<ExecResult>;
  image(
    tag: string,
    build: (docker: SharedDocker, options: CancelOptions) => Promise<unknown>,
    options?: CancelOptions,
  ): Promise<void>;
}
interface ServiceContainer {
  readonly container: Container;
  readonly host: string;
  readonly port: number;
}
class DedicatedServer implements ServiceContainer, AsyncDisposable {
  readonly container: Container;
  readonly host: string;
  readonly port: number;
  cleanup(): Promise<void>;
}
class SharedServer implements ServiceContainer {
  readonly container: Container;
  readonly host: string;
  readonly port: number;
}
class DockerDirectory implements AsyncDisposable {
  readonly path: string;
  readonly host: DockerHost;
  mkdir(name: string): Promise<void>;
  writeFile(name: string, content: string, mode?: number): Promise<void>; // mode 0o644 by default
  readFile(name: string): Promise<string>;
  chmod(name: string, mode: number): Promise<void>;
  symlink(target: string, name: string): Promise<void>;
}
// The host of the engine: exported as a type only, a directory gives it.
class DockerHost {
  readonly endpoint: string;
  get remote(): boolean; // true for an ssh:// engine
  shell(script: string, input?: string): Promise<ShellResult>; // an ssh:// engine only
}
interface ShellResult {
  stdout: string;
  stderr: string;
}

// @zukhruf/testing/postgres, mysql, mariadb, sqlserver: the shared types.
// Each of the four also exports DockerTestbedOptions.
interface Database extends AsyncDisposable {
  connectionString: string;
  image: string;
  containerId: string;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  cleanup: () => Promise<void>;
}
interface DatabaseOptions extends DockerTestbedOptions {
  labels?: Record<string, string>;
  image?: string;
  password?: string;
  database?: string; // for start(); database() always makes a new name
}

// @zukhruf/testing/postgres
interface PostgresOptions extends DatabaseOptions {
  user?: string;
  tmpFs?: Record<string, string>; // merges over { '/var/lib/postgresql': 'rw,size=<an eighth of the engine's memory, at least 512m>' }
}
type PostgresPoolOptions = Omit<
  pg.PoolConfig,
  'connectionString' | 'database' | 'user' | 'password'
>;
interface PostgresDatabase extends Database {
  pool(options?: PostgresPoolOptions): pg.Pool;
}
interface PostgresTemplateOptions {
  key: string; // names everything that build reads
  build(database: PostgresDatabase): Promise<void>; // once for each server and key
}
interface PostgresTemplate {
  database(options?: CancelOptions): Promise<PostgresDatabase>; // a clone; the first call on a server builds the template
}
class Postgres {
  constructor(options: PostgresOptions); // image 'postgres:18-alpine' by default
  database(options?: CancelOptions): Promise<PostgresDatabase>;
  start(options?: CancelOptions): Promise<PostgresDatabase>;
  template(options: PostgresTemplateOptions): PostgresTemplate;
}
function postgresPool(
  config: pg.PoolConfig,
): AsyncDisposable & { readonly pool: pg.Pool };

// @zukhruf/testing/mysql and @zukhruf/testing/mariadb
interface MysqlFamilyDatabase<Pool, PoolOptions> extends Database {
  query: (sql: string) => Promise<Record<string, string | null>[]>;
  pool(options?: PoolOptions): Pool;
}
// The base of Mysql and Mariadb, and the types of its protected members:
// exported as types only, so a test cannot extend it.
abstract class MysqlFamilyServer<Pool, PoolOptions> {
  database(
    options?: CancelOptions,
  ): Promise<MysqlFamilyDatabase<Pool, PoolOptions>>;
  start(
    options?: CancelOptions,
  ): Promise<MysqlFamilyDatabase<Pool, PoolOptions>>;
}
type DatabaseServerKind = 'postgres' | 'mysql' | 'mariadb' | 'sqlserver';
interface DatabaseCollector {
  readonly kind: DatabaseServerKind;
  execute(sql: string): string[]; // the command in the server's container that runs the SQL
  drop(name: string): string; // the SQL that drops the database if it exists
}
interface MysqlFamilyCollector extends DatabaseCollector {
  readonly client: string; // the client in the image
}
interface PoolServer {
  host: string;
  port: number;
}
interface PoolAccount {
  database: string;
  user: string;
  password: string;
}
interface OwnedPool<Pool> {
  readonly pool: Pool;
  end(): Promise<number>; // the number of connections that were still checked out
}
type MysqlOptions = DatabaseOptions;
type MysqlPoolOptions = Omit<
  mysql.PoolOptions,
  'uri' | 'database' | 'user' | 'password'
>;
type MysqlPool = Omit<mysql.Pool, 'end' | 'pool' | typeof Symbol.asyncDispose>;
type MysqlDatabase = MysqlFamilyDatabase<MysqlPool, MysqlPoolOptions>;
class Mysql {
  constructor(options: MysqlOptions); // image 'mysql:lts' by default
  database(options?: CancelOptions): Promise<MysqlDatabase>;
  start(options?: CancelOptions): Promise<MysqlDatabase>;
}
function mysqlPool(
  options: mysql.PoolOptions,
): AsyncDisposable & { readonly pool: MysqlPool };
type MariadbOptions = DatabaseOptions;
type MariadbPoolOptions = Omit<PoolConfig, 'database' | 'user' | 'password'>;
type MariadbPool = Omit<Pool, 'end' | typeof Symbol.asyncDispose>;
type MariadbDatabase = MysqlFamilyDatabase<MariadbPool, MariadbPoolOptions>;
class Mariadb {
  constructor(options: MariadbOptions); // image 'mariadb:lts' by default
  database(options?: CancelOptions): Promise<MariadbDatabase>;
  start(options?: CancelOptions): Promise<MariadbDatabase>;
}
function mariadbPool(
  config: PoolConfig,
): AsyncDisposable & { readonly pool: MariadbPool };

// @zukhruf/testing/sqlserver
interface SqlServerConfig {
  readonly server: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly options: {
    readonly encrypt: false;
    readonly trustServerCertificate: true;
  };
}
interface SqlServerDatabase extends Database {
  readonly config: SqlServerConfig; // new MssqlDataSource(config), new sql.ConnectionPool(config)
  login(options?: CancelOptions): Promise<SqlServerLogin>; // a new login and its user, with no permission
}
interface SqlServerLogin extends AsyncDisposable {
  readonly user: string; // the name of the login and of its user
  readonly password: string;
  readonly config: SqlServerConfig; // the database's config as this login
}
type SqlServerOptions = Omit<DatabaseOptions, 'image'>; // one image: 2025 CU11 by digest, with Full-Text Search
class SqlServer {
  static emulation(options: DockerTestbedOptions): Promise<string | false>; // why amd64 is emulated, or false
  constructor(options: SqlServerOptions);
  database(options?: CancelOptions): Promise<SqlServerDatabase>;
  start(options?: CancelOptions): Promise<SqlServerDatabase>;
}

// @zukhruf/testing/clickhouse
// It also exports, as types, DockerTestbedOptions, DedicatedServer and
// ServiceContainer of @zukhruf/testing/docker.
class ClickHouse {
  constructor({ environment, image }: DockerTestbedOptions & { image: string });
  start(options?: CancelOptions): Promise<DedicatedServer>;
}

// @zukhruf/testing/sqlite
interface SqliteDatabase extends AsyncDisposable {
  path: string;
  connection: DatabaseSync;
  cleanup: () => Promise<void>;
}
class Sqlite {
  writeLock(path: string, durationMs: number): Promise<AsyncDisposable>;
  database(): Promise<SqliteDatabase>;
}

// @zukhruf/testing/duckdb
interface DuckDBDatabase extends AsyncDisposable {
  connection: DuckDBConnection;
  cleanup: () => Promise<void>;
}
class DuckDB {
  database(): Promise<DuckDBDatabase>;
}

// @zukhruf/testing/bigquery
interface BigQueryDataset extends AsyncDisposable {
  dataset: Dataset;
  cleanup: () => Promise<void>;
}
class BigQuery {
  constructor({ projectId, location }: { projectId: string; location: string });
  dataset(): Promise<BigQueryDataset>;
}

// @zukhruf/testing/streams
interface StreamSource<T> extends Disposable {
  readonly stream: ReadableStream<T>;
  readonly state: 'open' | 'closed' | 'errored' | 'cancelled';
  enqueue(chunk: T): void;
  close(): void;
  error(reason: unknown): void;
}
type StreamResult<T> =
  | { status: 'completed'; chunks: T[] }
  | { status: 'errored'; chunks: T[]; error: unknown };
interface StreamReader<T> extends AsyncDisposable {
  read(): Promise<ReadableStreamReadResult<T>>;
  collectUntilError(): Promise<StreamResult<T>>;
}
class StreamHarness {
  source<T>(): StreamSource<T>;
  reader<T>(stream: ReadableStream<T>): StreamReader<T>;
}

// @zukhruf/testing/msw
type MswNetwork = NetworkApi<[InterceptorSource]>; // of msw/experimental
type MswServer = Pick<
  MswNetwork,
  'events' | 'use' | 'resetHandlers' | 'restoreHandlers' | 'listHandlers'
>;
interface MswInterception extends AsyncDisposable {
  server: MswServer;
  requests: Request[];
  readonly preload: URL;
  cleanup: () => Promise<void>;
}
class NetConnectNotAllowedError extends Error {
  readonly code: 'ENETUNREACH';
  readonly hosts: readonly string[];
}
class Msw {
  intercept(...handlers: AnyHandler[]): MswInterception;
}

// @zukhruf/testing/promptfoo
// Completed and Environment are of @zukhruf/process, EvaluateSummaryV3 of promptfoo.
interface PromptfooFolderOptions {
  files: Readonly<Record<string, string>>;
  environment: Environment;
  env?: Readonly<Record<string, string>>;
  nodeFlags?: readonly string[];
}
class PromptfooFolder implements AsyncDisposable {
  static create(options: PromptfooFolderOptions): Promise<PromptfooFolder>;
  run(
    args: readonly string[],
    options?: { signal?: AbortSignal },
  ): Promise<Completed>;
  eval(
    args?: readonly string[],
    options?: { signal?: AbortSignal },
  ): Promise<EvaluateSummaryV3>;
  read(file: string): Promise<string>;
  [Symbol.asyncDispose](): Promise<void>;
}

// @zukhruf/testing/preload
function notInstalled(...packages: [string, ...string[]]): string;
// @zukhruf/testing/oidc
// It also exports, as types, DockerTestbedOptions, DedicatedServer and
// ServiceContainer of @zukhruf/testing/docker.
type IdentityClaim = 'email' | 'email_verified' | 'name';
interface ResourceServer {
  readonly resource: string; // the aud of its access tokens
  readonly scopes: readonly string[];
  readonly identityClaims?: readonly IdentityClaim[]; // none when absent
}
interface ClientMetadataDocument {
  readonly name: string; // served at https://localhost:8443/clients/<name>
  readonly redirectUris: readonly [string, ...string[]];
  readonly clientName?: string;
}
interface OidcIssuerSettings {
  readonly resources: readonly ResourceServer[];
  readonly clients?: readonly ClientMetadataDocument[]; // one, 'test', by default
  readonly accessTokenTtlSeconds?: number; // 3600 by default
}
interface TokenRequest {
  readonly email: string;
  readonly resource: string;
  readonly scope?: string; // the resource's scopes by default
  readonly client?: string; // 'test' by default
}
interface TokenResponse {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresIn: number;
  readonly scope: string;
}
interface AuthorizeOptions extends CancelOptions {
  readonly email: string;
  readonly fetch?: typeof globalThis.fetch;
}
type OidcIssuerService = {
  readonly image: string;
  readonly environment: Readonly<Record<string, string>>;
};
interface SecureOidcIssuerService extends OidcIssuerService {
  readonly url: URL; // https://<name>:8443/, the iss of its tokens
  readonly certificate: string; // the PEM that a client trusts
}
interface StartedOidcIssuer extends AsyncDisposable {
  readonly url: URL;
  readonly server: DedicatedServer;
  client(name?: string): URL;
  signIn(request: TokenRequest, cancel?: CancelOptions): Promise<TokenResponse>;
  issueToken(
    claims: Readonly<Record<string, unknown>>,
    cancel?: CancelOptions,
  ): Promise<string>;
}
class OidcIssuer {
  constructor(options: DockerTestbedOptions);
  image(cancel?: CancelOptions): Promise<string>;
  service(
    settings: OidcIssuerSettings,
    cancel?: CancelOptions,
  ): Promise<OidcIssuerService>;
  secureService(
    name: string,
    settings: OidcIssuerSettings,
    cancel?: CancelOptions,
  ): Promise<SecureOidcIssuerService>;
  start(
    settings: OidcIssuerSettings,
    cancel?: CancelOptions,
  ): Promise<StartedOidcIssuer>;
}
function authorize(
  authorizationUrl: URL,
  options: AuthorizeOptions,
): Promise<URL>;

// @zukhruf/testing/typescript
interface ConsumerProjectOptions {
  readonly modules: string;
  readonly notInstalled?: readonly string[]; // none when absent
  readonly files: Readonly<Record<string, string>> & {
    readonly 'package.json'?: never;
    readonly 'tsconfig.json'?: never;
  };
}
interface Diagnostic {
  readonly file: string;
  readonly line: number; // the first line is 1
  readonly code: number; // 2307 for TS2307
  readonly message: string;
}
interface ConsumerProject extends AsyncDisposable {
  diagnostics(): Promise<Diagnostic[]>;
}
class TypeScriptConsumer {
  project(options: ConsumerProjectOptions): Promise<ConsumerProject>;
}
```

## Documentation

**Decisions**: the [architecture decision records](./docs/adr) tell why the design is as it is.

- [ADR 0002](./docs/adr/0002-each-area-has-its-own-import-path.md): each area has its own import path.
- [ADR 0004](./docs/adr/0004-a-servers-handler-is-a-node-request-listener.md): a server's handler is a Node.js request listener (superseded by net ADR 0006).
- [ADR 0005](./docs/adr/0005-a-background-server-owns-its-connections.md): a background server owns its connections (superseded by ADR 0009).
- [ADR 0006](./docs/adr/0006-a-killed-run-is-cleaned-by-nodes-global-setup-and-teardown.md): a killed run is cleaned by Node's global setup and teardown (superseded by ADR 0048, then ADR 0060).
- [ADR 0007](./docs/adr/0007-a-database-fixture-takes-the-environment.md): a database fixture takes the environment.
- [ADR 0009](./docs/adr/0009-a-test-never-changes-the-environment-of-its-process.md): a test never changes the environment of its process.
- [ADR 0010](./docs/adr/0010-the-msw-area-is-always-strict-and-records-each-request.md): the msw area is always strict and records each request (superseded in part by ADR 0029).
- [ADR 0011](./docs/adr/0011-the-run-id-in-a-databases-name-is-its-owner-reference-and-one-collector-for-each-kind-drops-a-dead-runs-databases.md): the run id in a database's name is its owner reference, and one collector for each kind drops a dead run's databases (superseded in part by ADR 0032 and ADR 0060: the name is random).
- [ADR 0012](./docs/adr/0012-a-shared-server-belongs-to-one-version-of-the-package-and-the-global-teardown-removes-the-servers-of-every-other-version.md): a shared server belongs to one version of the package, and the global teardown removes the servers of every other version (superseded by ADR 0019).
- [ADR 0013](./docs/adr/0013-the-docker-area-is-a-testbed-that-takes-engine-api-bodies-and-the-run-is-not-part-of-its-api.md): the Docker area is a testbed that takes Engine API bodies, and the run is not part of its API (superseded in part by ADR 0025, ADR 0039, ADR 0047, ADR 0048, ADR 0049 and ADR 0060).
- [ADR 0014](./docs/adr/0014-a-test-process-holds-a-process-lease-and-the-global-teardown-keeps-the-shared-servers-of-a-version-that-has-one.md): a test process holds a process lease, and the global teardown keeps the shared servers of a version that has one (superseded by ADR 0060).
- [ADR 0015](./docs/adr/0015-a-test-that-needs-docker-requires-it.md): a test that needs Docker requires it.
- [ADR 0016](./docs/adr/0016-a-test-helper-goes-into-an-area-when-three-repositories-have-its-knowledge-and-it-does-not-use-mock.md): a test helper goes into an area when three repositories have its knowledge and it does not use `mock`.
- [ADR 0017](./docs/adr/0017-a-project-gives-its-shared-servers-to-prebuild-and-the-global-setup-creates-them-before-the-run.md): a project gives its shared servers to `prebuild`, and the global setup creates them before the run (rejected).
- [ADR 0018](./docs/adr/0018-a-preload-is-a-file-of-the-package-and-its-url-gives-its-settings.md): a preload is a file of the package, and its URL gives its settings.
- [ADR 0019](./docs/adr/0019-a-shared-servers-name-comes-from-its-request-and-the-global-teardown-removes-it-after-a-ttl.md): a shared server's name comes from its request, and the global teardown removes it after a TTL (superseded by ADR 0060).
- [ADR 0020](./docs/adr/0020-a-reaper-container-removes-a-runs-engine-objects-when-the-attach-that-holds-it-closes-and-recovery-keeps-the-local-records.md): a reaper container removes a run's engine objects when the attach that holds it closes, and recovery keeps the local records (superseded by ADR 0060).
- [ADR 0021](./docs/adr/0021-a-test-helper-in-the-test-support-of-three-packages-goes-into-an-area-when-no-public-package-does-its-work.md): a test helper in the test support of three packages goes into an area when no public package does its work (superseded in part by process ADR 0001).
- [ADR 0022](./docs/adr/0022-a-reaper-starts-again-after-a-restart-of-its-engine-and-removes-itself-at-its-end.md): a reaper starts again after a restart of its engine and removes itself at its end (superseded by ADR 0060).
- [ADR 0023](./docs/adr/0023-the-reaper-removes-the-runs-host-directories.md): the reaper removes the run's host directories (superseded by ADR 0060).
- [ADR 0024](./docs/adr/0024-a-run-holds-one-ssh-connection-to-an-ssh-engine-and-its-test-processes-reach-the-engine-host-through-it.md): a run holds one SSH connection to an SSH engine, and its test processes reach the engine host through it (superseded by ADR 0048 and ADR 0049).
- [ADR 0025](./docs/adr/0025-recovery-and-the-global-teardown-make-no-engine-call-and-a-test-process-has-no-process-record.md): recovery and the global teardown make no engine call, and a test process has no process record (superseded by ADR 0048).
- [ADR 0026](./docs/adr/0026-a-database-handle-owns-its-pools-and-its-disposal-ends-them-before-it-drops-the-database.md): a database handle owns its pools, and its disposal ends them before it drops the database (amended by ADR 0051; superseded in part by ADR 0052 for SQL Server).
- [ADR 0027](./docs/adr/0027-a-sql-server-with-full-text-search-runs-an-image-that-the-fixture-builds-on-the-engine-from-the-plain-image.md): a SQL Server with Full-Text Search runs an image that the fixture builds on the engine from the plain image (superseded in part by ADR 0051).
- [ADR 0028](./docs/adr/0028-an-interceptions-disposal-waits-until-the-client-has-closed-each-connection-that-the-server-closed.md): an interception's disposal waits until the client has closed each connection that the server closed.
- [ADR 0029](./docs/adr/0029-the-interceptions-of-a-process-share-one-msw-network-over-the-socket-interceptor-and-each-connection-to-an-address-that-is-not-a-loopback-address-fails.md): the interceptions of a process share one msw network over the socket interceptor, and each connection to an address that is not a loopback address fails.
- [ADR 0030](./docs/adr/0030-an-http-servers-disposal-waits-until-a-client-of-the-process-has-closed-each-connection-that-the-server-closed.md): an HTTP server's disposal waits until a client of the process has closed each connection that the server closed (superseded by net ADR 0006).
- [ADR 0031](./docs/adr/0031-a-reaper-writes-a-line-for-each-call-that-hits-its-request-time-limit-and-then-keeps-its-stopped-container.md): a reaper writes a line for each call that hits its request time limit, and then keeps its stopped container (superseded by ADR 0060).
- [ADR 0032](./docs/adr/0032-a-database-records-itself-before-it-is-created-and-the-reaper-drops-only-the-databases-that-its-run-recorded.md): a database records itself before it is created, and the reaper drops only the databases that its run recorded (superseded by ADR 0060).
- [ADR 0033](./docs/adr/0033-a-process-that-creates-its-runs-reaper-takes-a-creator-lease-first-and-a-new-reaper-waits-for-its-first-hold-until-that-lease-is-gone.md): a process that creates its run's reaper takes a creator lease first, and a new reaper waits for its first hold until that lease is gone (superseded by ADR 0060).
- [ADR 0034](./docs/adr/0034-a-reaper-stops-with-sigkill-the-signal-that-already-ended-it-at-each-stop.md): a reaper stops with SIGKILL, the signal that already ended it at each stop (superseded in part by ADR 0060: the decision holds for the reaper of `@zukhruf/docker-reaper`).
- [ADR 0035](./docs/adr/0035-a-database-fixture-waits-for-the-ready-line-of-its-server-in-the-logs-of-its-container-and-then-sends-one-query.md): a database fixture waits for the ready line of its server in the logs of its container, and then sends one query.
- [ADR 0036](./docs/adr/0036-a-service-waits-until-it-is-ready-with-a-wait-strategy-that-the-testbed-runs-under-a-startup-time-limit-and-a-container-that-stops-fails-with-its-exit.md): a service waits until it is ready with a wait strategy that the testbed runs under a startup time limit, and a container that stops fails with its exit.
- [ADR 0037](./docs/adr/0037-a-postgres-servers-data-directory-is-an-eighth-of-the-engines-memory-and-its-memory-limit-grows-by-that-disk.md): a Postgres server's data directory is an eighth of the engine's memory, and its memory limit grows by that disk (superseded in part by ADR 0042 and ADR 0047).
- [ADR 0038](./docs/adr/0038-a-postgres-template-is-built-once-for-each-server-and-key-under-an-advisory-lock-and-each-database-of-it-is-a-file-copy-clone.md): a Postgres template is built once for each server and key, under an advisory lock, and each `database()` of it is a FILE_COPY clone (superseded in part by ADR 0039 and ADR 0060).
- [ADR 0039](./docs/adr/0039-a-test-container-takes-the-lowest-cpu-weight-and-no-cpu-quota.md): a test container takes the lowest CPU weight and no CPU quota (superseded by ADR 0047).
- [ADR 0040](./docs/adr/0040-a-promptfoo-folder-takes-the-environment-and-passes-only-its-node-options-to-each-run.md): a promptfoo folder takes the environment and passes only its NODE_OPTIONS to each run.
- [ADR 0041](./docs/adr/0041-the-runs-ssh-connection-lives-in-a-worker-thread-and-the-synchronous-global-teardown-closes-it-before-the-runner-exits.md): the run's SSH connection lives in a worker thread, and the synchronous global teardown closes it before the runner exits (superseded by ADR 0048).
- [ADR 0042](./docs/adr/0042-a-database-server-takes-the-connections-that-an-eighth-of-the-engines-memory-holds-and-sql-server-gets-the-memory-of-its-default-workers.md): a database server takes the connections that an eighth of the engine's memory holds, and SQL Server gets the memory of its default workers (superseded in part by ADR 0047, and by ADR 0052 for SQL Server's disk).
- [ADR 0043](./docs/adr/0043-the-runs-ssh-connection-has-at-most-a-fixed-number-of-channel-opens-in-flight-and-a-permit-ends-with-its-open.md): the run's SSH connection has at most a fixed number of channel opens in flight, and a permit ends with its open (superseded: the bound moved to ADR 0015 of `@zukhruf/ssh`).
- [ADR 0044](./docs/adr/0044-the-create-database-statements-of-a-sql-server-wait-for-each-other-on-an-application-lock-in-master.md): the CREATE DATABASE statements of a SQL Server wait for each other on an application lock in master.
- [ADR 0045](./docs/adr/0045-each-call-of-a-docker-backed-server-and-the-image-build-takes-the-callers-signal-and-each-wait-on-its-path-ends-at-its-abort.md): each call of a Docker-backed server, and the image build, takes the caller's signal, and each wait on its path ends at its abort (superseded in part by ADR 0060).
- [ADR 0046](./docs/adr/0046-a-connection-to-a-sql-server-that-fails-after-its-readiness-rejects-with-the-state-and-the-last-lines-of-the-output-of-its-container.md): a connection to a SQL Server that fails after its readiness rejects with the state and the last lines of the output of its container (amended by ADR 0052: SQL Server handles give no pool).
- [ADR 0047](./docs/adr/0047-a-test-container-gets-no-memory-limit-cpu-weight-or-cpu-quota-from-the-testbed.md): a test container gets no memory limit, CPU weight or CPU quota from the testbed.
- [ADR 0048](./docs/adr/0048-a-test-process-that-no-global-setup-started-is-a-run-of-its-own-and-holds-its-own-reaper.md): a test process that no global setup started is a run of its own, and holds its own reaper (superseded by ADR 0060).
- [ADR 0049](./docs/adr/0049-on-an-ssh-engine-a-test-reaches-a-published-port-directly-at-the-address-of-the-engine-host-not-through-an-ssh-channel.md): on an SSH engine, a test reaches a published port directly at the address of the engine host, not through an SSH channel (superseded in part by ADR 0050).
- [ADR 0050](./docs/adr/0050-a-test-process-holds-one-client-of-each-engine-and-on-an-ssh-engine-its-own-ssh-connection-which-joins-no-control-master.md): a test process holds one client of each engine, and on an SSH engine its own SSH connection, which joins no control master (superseded in part by ADR 0060).
- [ADR 0051](./docs/adr/0051-a-sql-server-runs-one-image-sql-server-2025-cu11-by-digest-with-full-text-search-as-express.md): a SQL Server runs one image: SQL Server 2025 CU11 by digest, with Full-Text Search, as Express.
- [ADR 0052](./docs/adr/0052-a-sql-server-keeps-a-stock-of-databases-made-ahead-and-database-takes-one-by-a-rename.md): a SQL Server keeps a stock of databases made ahead, and `database()` takes one by a rename.
- [ADR 0053](./docs/adr/0053-a-shared-server-can-take-more-than-one-start-attempt.md): a shared server can take more than one start attempt (amended by ADR 0060).
- [ADR 0054](./docs/adr/0054-a-sql-server-database-creates-a-login-with-no-permission-and-the-logins-disposal-ends-its-sessions-before-it-drops-it.md): a SQL Server database creates a login with no permission, and the login's disposal ends its sessions before it drops it (superseded in part by ADR 0060: an undo step in place of a login record).
- [ADR 0055](./docs/adr/0055-a-test-clock-moves-on-its-own-only-while-its-test-is-idle-and-only-to-its-next-timer.md): a test clock moves on its own only while its test is idle, and only to its next timer (superseded by ADR 0056).
- [ADR 0056](./docs/adr/0056-a-test-clock-moves-only-when-its-test-steps-it-and-settles-its-attached-targets-before-each-move.md): a test clock moves only when its test steps it, and settles its attached targets before each move.
- [ADR 0057](./docs/adr/0057-the-last-interceptions-disposal-waits-until-each-socket-of-the-process-has-connected-or-closed.md): the last interception's disposal waits until each socket of the process has connected or closed.
- [ADR 0058](./docs/adr/0058-an-interception-gives-a-child-process-a-preload-that-sends-each-request-of-the-child-to-the-interception.md): an interception gives a child process a preload that sends each request of the child to the interception.
- [ADR 0059](./docs/adr/0059-a-test-oidc-issuer-is-oidc-provider-in-an-image-of-the-package-and-each-origin-that-a-request-reaches-is-an-issuer.md): a test OIDC issuer is oidc-provider in an image of the package, and each origin that a request reaches is an issuer.
- [ADR 0060](./docs/adr/0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md): what a test process creates on an engine belongs to its DockerOwner.
- [ADR 0061](./docs/adr/0061-a-typescript-consumer-is-a-project-in-memory-that-the-api-of-typescript-7-checks-with-one-strict-configuration.md): a TypeScript consumer is a project in memory that the API of TypeScript 7 checks with one strict configuration.

**Copied code**: [Code copied into this package](./docs/copied-code.md) records each copy of code in this package, as the Rule of Three asks.

## Development

```sh
npx nx run testing:test        # builds, then runs the tests
npx nx run testing:typecheck   # formats, lints, then type checks
```

The tests that need Docker run on every machine, and fail when the engine does not answer. CI runs every test on Linux, where Docker runs Linux containers. The `test` target runs beside the other tasks: no target may run alone (`zukhruf/no-serial-target`, #6729). A test that fails because another task runs beside it shares state or a timing, and that is work to remove (#6308).
