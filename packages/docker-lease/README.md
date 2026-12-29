# @zukhruf/docker-lease

Hold a container on a Docker engine for exactly as long as this process lives. When the process ends, for any reason, SIGKILL too, the engine removes the container. Other processes on the same engine see from the container that its owner lives, and wait for its end.

A **lease** is that container. Its owner runs a command in it, an exec, and keeps the connection of that exec open. The kernel closes the connection when the owner ends, the exec ends, the container ends with it, and the engine removes it (`AutoRemove`). A lease can have a **name**. The engine gives a name to one container at a time, so one process at a time holds a named lease.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/docker-lease
```

```ts
import { Docker } from '@zukhruf/docker';
import { DockerLeases } from '@zukhruf/docker-lease';

const docker = await Docker.connect({
  clock: globalThis,
  environment: process.env,
});
const leases = new DockerLeases({ docker, image: 'busybox:1.37.0' });
```

## Show that this process lives

`hold()` gives a lease with no name. Another process finds it by its labels, or by the label `dev.zukhruf.docker-lease` of each lease, and its container is gone soon after this process ends.

```ts
const users = new DockerLeases({
  docker,
  image: 'busybox:1.37.0',
  labels: { 'com.example.uses-server': 'postgres-18' },
});
await using lease = await users.hold();
```

## Let one process at a time do a job

`acquire()` waits until this process has the name. `tryAcquire()` gives `undefined` at once when another process has it.

```ts
await using lease = await leases.acquire('example-migrate');
await migrate({ signal: lease.signal });
```

`lease.signal` aborts with `LeaseLostError` when the lease ends before its owner gave it up, for example when the engine stops or restarts. After that, another process can have the name.

## Give a lease up

The disposal removes the container and waits until the engine confirms that it is gone. It rejects when it cannot know, and on an engine that stopped answering it waits with no limit. It also closes the connection, so the lease ends although no answer comes.

`abandon()` only closes the connection. It sends no request and does not wait, so use it in a process that must exit, or on an engine that may not answer. The engine then removes the container, and the name is free a moment after the call. `lease.signal` does not abort, and a disposal after it does nothing more.

```ts
const lease = await users.hold();
process.once('SIGTERM', () => lease.abandon());
```

## Ask who holds a lease

`leases.isHeld(name)` tells whether a living process has the name. `lease.isHeld()` asks the engine whether this process still has its lease. Both only look, and with `{ ref: false }` the question does not keep the process running. Do not judge a lease by the state of its container: after a restart of the engine, the container of a dead owner can still run.

```ts
await leases.isHeld('example-migrate');
```

## Judge a lease from a shell script

A script in a container cannot import this package. `LEASE_STATE_SCRIPT` is the same rule as a function of the POSIX shell, for a script that has the Docker CLI.

```ts
const script = `${LEASE_STATE_SCRIPT}
lease_state "$1"`;
```

`lease_state <id>` writes `living`, `dead` or `ended`. A `dead` lease runs with no living owner, so only its removal ends it. When the engine does not tell, the function writes nothing and fails. Do not read that as the end of an owner.

## Wait for the end of a lease

`released()` waits for the end of the lease that has the name now, and does not take the name. With no such lease, it ends at once.

```ts
await leases.released('example-migrate', { signal });
```

## What happens underneath

| Call                       | On the engine                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hold()`                   | Creates the container with no name of its own, attaches, and starts it. Then it starts an exec whose connection it keeps, and moves the hold of the container from the attach to the exec: the first process of the container now reads a pipe that only the exec holds open. At last it closes the attach ([ADR 0005](./docs/adr/0005-the-owner-holds-its-lease-by-an-exec-because-an-engine-forgets-an-attach-at-its-restart.md)) |
| `acquire(name)`            | Does what `hold()` does, checks that the engine lists the exec, and renames the container to `name`. When the name is taken, it waits for the end of the container that has it and renames again. The waiter keeps its own running container meanwhile ([ADR 0002](./docs/adr/0002-a-lease-gets-its-name-only-once-it-runs.md))                                                                                                     |
| `tryAcquire(name)`         | Looks for the name first, and starts nothing when a living owner has it. Else as `acquire()`, and it gives `undefined` once a living owner has the name                                                                                                                                                                                                                                                                             |
| `released(name)`           | Finds the container that has the name now, opens its events, looks whether its owner lives, waits for its end, and removes it when the engine did not. When the engine restarts meanwhile, the events end, and it looks again                                                                                                                                                                                                       |
| A dead owner               | A lease that runs and has no exec has no owner: the engine keeps execs in memory only, so it forgot this one at a restart. `acquire()`, `tryAcquire()` and `released()` remove that container by its id. No time decides.                                                                                                                                                                                                           |
| Disposal of a lease        | Closes the connection, removes the container by its id, so it never removes the lease of a later owner, and waits until it is gone                                                                                                                                                                                                                                                                                                  |
| `abandon()`                | Closes the connection, and the engine removes the container                                                                                                                                                                                                                                                                                                                                                                         |
| A call that fails          | Closes the connection of its own container and rejects at once with the failure or the reason of the abort. The engine then removes the container by itself, so an engine that stopped answering cannot hold the call back. A removal in the background, which never keeps the process running, covers a container that nothing else ends                                                                                           |
| A connection that is cut   | `lease.signal` aborts, and the process removes the container by its id. When it cannot reach the engine, the next call on the same client removes it                                                                                                                                                                                                                                                                                |
| The process ends           | The kernel closes the connection, the exec ends, the pipe closes, and the engine removes the container                                                                                                                                                                                                                                                                                                                              |
| The machine vanishes       | The exec writes one byte each 15 s, so the kernel of the engine's host ends the dead connection ([root ADR 0012](../../docs/adr/0012-a-holder-on-a-docker-engine-writes-a-keep-alive-byte-each-15-seconds-so-the-engine-host-ends-the-connection-of-a-holder-that-went-away.md))                                                                                                                                                    |
| The engine's host vanishes | A waiter learns it from the keep-alive of its connection: over SSH set `ServerAliveInterval`, else the wait goes on until the host comes back or `signal` aborts                                                                                                                                                                                                                                                                    |

The first process of the container stays `sh` and does not become `cat`, because it must collect the ended processes of a container that joins its process namespace, and `cat` leaves each of them as a zombie.

A lease has no network (`NetworkMode: none`), because the engine sets up and removes the networks of containers one by one, about 60 ms for each end. The end of 100 leases at once takes 850 ms, and took 6,020 ms on the default network (devbox, Docker Engine 29.10.1, one run each, 2026-12-29).

## Errors

| Error                | When                                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LeaseLostError`     | The reason of `lease.signal`: the lease ended before its owner gave it up. It is the class of `@zukhruf/lease`                                                                                |
| `ImageNotFoundError` | The engine does not have `image`. The package never pulls. It is the class of `@zukhruf/docker`; pull the image and retry                                                                     |
| `NameTakenError`     | The name belongs to a container that is no lease. No wait frees it, and the package does not touch that container. `takenName` and `container` tell which                                     |
| `Error`              | The image has no `cat`, `head`, `timeout` or `mkfifo`: the message names the image. With no `sh`, the engine refuses the start with a `DockerEngineError` that names `sh`                     |
| `Error`              | A wait for a name lost its connection, and the owner still lives: the message says that the events of the engine ended, and `cause` has the reason. Call again                                |
| `Error`              | `acquire()` or `tryAcquire()` on an engine that does not list the execs of a container. Others could not tell there that the owner lives, so the package gives no named lease. `hold()` works |

## Warnings

A failure that no caller waits for is a process warning, in the shape of [root ADR 0010](../../docs/adr/0010-a-package-warning-names-its-type-code-and-subject-and-keeps-the-failure-as-its-cause.md).

| Warning              | Code                                 | Detail            | When                                                                                                                                                       |
| -------------------- | ------------------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DockerLeaseWarning` | `ZUKHRUF_DOCKER_LEASE_REMOVE_FAILED` | `container: <id>` | A call failed or was aborted, or a lease was lost, and the engine refused the removal of that container, which no caller waits for. The container can stay |

## What the package does not do

- **It gives no fencing token and no order of arrival.** A process that stopped for a while can still write after it lost its lease. `@zukhruf/mutex` gives a token, an order and a heartbeat.
- **It removes no other object of a dead process.** A lease tells that its owner ended. A cleanup of its containers, volumes and networks is another package.
- **It has no time to live.** A lease ends with its owner, not after a time.
- **It does not remove a container that never started.** A process that is killed between the create and the start leaves one. It has no name of the caller, so it blocks nobody, and it runs nothing. Find it by its labels and the status `created`. A `hold()` that is cancelled while its create is on the way can leave one too, when the process exits first.
- **It does not remove a lease with no name whose owner died around a restart of the engine.** With `live-restore`, the container runs on with no owner, and nobody waits for it. A lease with a name is removed by the next process that wants the name.

## Who uses it

| Consumer                        | How                                                                                                                                                     | Record              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `@zukhruf/mutex`                | The claim of `DockerEngineStore`; the store adds the token and the heartbeat                                                                            | #8564, #3147, #6210 |
| `@zukhruf/testing`              | The build lease of `DockerTestbed.image()` (`acquire`). Its other leases are those of `@zukhruf/docker-reaper`                                          | #8564, #9656        |
| `@zukhruf/docker-reaper`        | A lease for each process, one for each of its containers, which runs in the process namespace of that lease, and one for each use of a shared container | #5785               |
| `@deepagents/sandbox` (planned) | One build of a sandbox template at a time                                                                                                               | deepagents #9620    |

## The same concepts in other systems

| Concept                | Other systems                                                                                                                                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lease                  | [Lease](https://kubernetes.io/docs/concepts/architecture/leases/) of Kubernetes, for the heartbeat of a node (no rival) and for leader election (one holder)                                                     |
| A lease with its owner | [`Session`](https://pkg.go.dev/go.etcd.io/etcd/client/v3/concurrency#Session) of etcd: "a lease kept alive for the lifetime of a client"; an ephemeral node of ZooKeeper; `Presence` of `@zukhruf/fs` for a file |
| A layer on the client  | `concurrency` on `clientv3` of etcd, `tools/leaderelection` of client-go, `curator-recipes` on `curator-client`                                                                                                  |

No npm package does this. Searches on 2026-12-22 for docker with lifetime, cleanup, reaper, lease, lock and ephemeral found clients (`dockerode`), checks (`is-docker`) and a tool that frees disk space (`docker-reaper`).

## API

```ts
export interface DockerLeasesOptions {
  /** The client of the engine. The caller owns it; its disposal ends each lease. */
  docker: Docker;
  /** An image on the engine with `sh`, `cat`, `head`, `timeout` and `mkfifo`. The package never pulls it. */
  image: string;
  /** The labels of each lease, so that others can find it. */
  labels?: Readonly<Record<string, string>>;
}

export class DockerLeases {
  constructor(options: DockerLeasesOptions);
  hold(options?: CancelOptions): Promise<DockerLease>;
  acquire(name: string, options?: CancelOptions): Promise<DockerLease>;
  tryAcquire(
    name: string,
    options?: CancelOptions,
  ): Promise<DockerLease | undefined>;
  isHeld(name: string, options?: RequestOptions): Promise<boolean>;
  released(name: string, options?: CancelOptions): Promise<void>;
}

/** The container that a lease stands for: what the constructor of DockerLease takes. DockerLeases gives it; a type only. */
export interface HeldContainer extends AsyncDisposable {
  readonly id: string;
  readonly lost: AbortSignal;
  isHeld(options: RequestOptions): Promise<boolean>;
  abandon(): void;
}

export class DockerLease implements Lease, AsyncDisposable {
  /** The id of the container. */
  readonly id: string;
  /** Aborts once with LeaseLostError when the lease ends before its owner gave it up. */
  readonly signal: AbortSignal;
  isHeld(options?: RequestOptions): Promise<boolean>;
  /** Gives the lease up by closing its connection: no request and no wait. A disposal after it does nothing more. */
  abandon(): void;
  /** Closes the connection, removes the container, and waits until it is gone. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** The name belongs to a container of something else, so no wait frees it. */
export class NameTakenError extends Error {
  readonly takenName: string;
  readonly container: string;
}

/** The type of a process warning about the container of a call that failed or of a lost lease, which the engine did not remove. */
export class DockerLeaseWarning extends Error {
  readonly code = 'ZUKHRUF_DOCKER_LEASE_REMOVE_FAILED';
  readonly detail: string;
}

export { LeaseLostError } from '@zukhruf/lease';

/** The shell function `lease_state <id>`, which writes `living`, `dead` or `ended`. */
export const LEASE_STATE_SCRIPT: string;
```

`signal` of the options ends a wait, not a lease that was given. `@zukhruf/docker` gets one new method for this package, `container.rename(name)`, the request `POST /containers/{id}/rename` of the Engine API. A taken name rejects with its `NameConflictError`.

## Now, later, never

| Now                                                                                                     | Later              | Never                                                                                      |
| ------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------ |
| `hold`, `acquire`, `tryAcquire`, `released`, `isHeld`, `abandon`, the loss signal, the rule for scripts | Nothing is planned | Fencing tokens, order of arrival, permits, a time to live, pulls, cleanup of other objects |

## Documentation

- [Copied code](./docs/copied-code.md)
- [ADR 0001: A lease that ends with its process is a package on top of the Docker client](./docs/adr/0001-a-lease-that-ends-with-its-process-is-a-package-on-top-of-the-docker-client.md)
- [ADR 0002: A lease gets its name only once it runs](./docs/adr/0002-a-lease-gets-its-name-only-once-it-runs.md)
- [ADR 0003: The container of a lease stops with SIGKILL](./docs/adr/0003-the-container-of-a-lease-stops-with-sigkill.md)
- [ADR 0004: A lease never keeps its process running](./docs/adr/0004-a-lease-never-keeps-its-process-running.md)
- [ADR 0005: The owner holds its lease by an exec, because an engine forgets an attach at its restart](./docs/adr/0005-the-owner-holds-its-lease-by-an-exec-because-an-engine-forgets-an-attach-at-its-restart.md)

## Development

```sh
npx nx run docker-lease:build
npx nx run docker-lease:test
npx nx run docker-lease:typecheck
```

The tests need a Docker engine on a Unix socket, and `sh` and the Docker CLI on the machine. The tests of a restart run `docker:29.9.3-dind` as a privileged container and need Linux. `src/docker-leases.ts` has the calls, `src/lease-container.ts` has the container with its two scripts, `src/lease-state-script.ts` has the rule for scripts that cannot import the package, and `src/docker-lease.ts` has the lease that a caller gets.
