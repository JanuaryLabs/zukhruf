# @zukhruf/docker-lease

Hold a container on a Docker engine for exactly as long as this process lives. When the process ends, for any reason, SIGKILL too, the engine removes the container. Other processes on the same engine see from the container that its owner lives, and wait for its end.

A **lease** is that container. It runs `cat` on the standard input of a connection that its owner keeps open. The kernel closes the connection when the owner ends, `cat` reads the end of its input, and the engine removes the container (`AutoRemove`). A lease can have a **name**. The engine gives a name to one container at a time, so one process at a time holds a named lease.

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

`lease.signal` aborts with `LeaseLostError` when the lease ends before its disposal, for example when the engine stops. After that, another process can have the name.

## Wait for the end of a lease

`released()` waits for the end of the lease that has the name now, and does not take the name. With no such lease, it ends at once.

```ts
await leases.released('example-migrate', { signal });
```

## What happens underneath

| Call                 | On the engine                                                                                                                                                                                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hold()`             | Creates the container with no name of its own, attaches, starts it, and reads its first byte: the lease runs                                                                                                                                                                              |
| `acquire(name)`      | Does what `hold()` does, then renames the container to `name`. When the name is taken, it waits for the end of the container that has it and renames again. The waiter keeps its own running container meanwhile ([ADR 0002](./docs/adr/0002-a-lease-gets-its-name-only-once-it-runs.md)) |
| `tryAcquire(name)`   | Looks for the name first, and starts nothing when it is taken. Else as `acquire()`, with one rename                                                                                                                                                                                       |
| `released(name)`     | Finds the container that has the name now, waits for its end by its id, and removes it when the engine did not                                                                                                                                                                            |
| Disposal of a lease  | Removes the container by its id, so it never removes the lease of a later owner                                                                                                                                                                                                           |
| A call that fails    | Closes the connection of its own container and rejects at once with the failure or the reason of the abort. The engine then removes the container by itself, so an engine that stopped answering cannot hold the call back                                                                |
| The process ends     | The kernel closes the connection, `cat` ends, and the engine removes the container                                                                                                                                                                                                        |
| The machine vanishes | The container writes one byte each 15 s, so the kernel of the engine's host ends the dead connection ([root ADR 0012](../../docs/adr/0012-a-holder-on-a-docker-engine-writes-a-keep-alive-byte-each-15-seconds-so-the-engine-host-ends-the-connection-of-a-holder-that-went-away.md))     |

## Errors

| Error                | When                                                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LeaseLostError`     | The reason of `lease.signal`: the lease ended before its disposal. It is the class of `@zukhruf/lease`                                                          |
| `ImageNotFoundError` | The engine does not have `image`. The package never pulls. It is the class of `@zukhruf/docker`; pull the image and retry                                       |
| `NameTakenError`     | The name belongs to a container that is no lease. No wait frees it, and the package does not touch that container. `takenName` and `container` tell which       |
| `Error`              | The image has no `cat`, `head` or `timeout`: the message names the image. With no `sh`, the engine refuses the start with a `DockerEngineError` that names `sh` |

## Warnings

A failure that no caller waits for is a process warning, in the shape of [root ADR 0010](../../docs/adr/0010-a-package-warning-names-its-type-code-and-subject-and-keeps-the-failure-as-its-cause.md).

| Warning              | Code                                 | Detail            | When                                                                                                                                                                 |
| -------------------- | ------------------------------------ | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DockerLeaseWarning` | `ZUKHRUF_DOCKER_LEASE_REMOVE_FAILED` | `container: <id>` | A call failed or was aborted before its container ran, and the removal of that container, which no caller waits for, fails too. A container that never started stays |

## What the package does not do

- **It gives no fencing token and no order of arrival.** A process that stopped for a while can still write after it lost its lease. `@zukhruf/mutex` gives a token, an order and a heartbeat.
- **It removes no other object of a dead process.** A lease tells that its owner ended. A cleanup of its containers, volumes and networks is another package.
- **It has no time to live.** A lease ends with its owner, not after a time.
- **It does not remove a container that never started.** A process that is killed between the create and the start leaves one. It has no name of the caller, so it blocks nobody, and it runs nothing. Find it by its labels and the status `created`.

## Who uses it

| Consumer                        | How                                                                                                                                                     | Record              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `@zukhruf/mutex`                | The claim of `DockerEngineStore`; the store adds the token and the heartbeat                                                                            | #8564, #3147, #6210 |
| `@zukhruf/testing`              | The process lease of a shared server and the creator lease of a reaper; the reaper's script takes its sweep lease by the same rules                     | #8564               |
| The reaper package (planned)    | A lease for each process, one for each of its containers, which runs in the process namespace of that lease, and one for each use of a shared container | #5785               |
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
  /** An image on the engine with `sh`, `cat`, `head` and `timeout`. The package never pulls it. */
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
  released(name: string, options?: CancelOptions): Promise<void>;
}

export class DockerLease implements Lease, AsyncDisposable {
  /** The id of the container. */
  readonly id: string;
  /** Aborts once with LeaseLostError when the lease ends before its disposal. */
  readonly signal: AbortSignal;
  [Symbol.asyncDispose](): Promise<void>;
}

/** The name belongs to a container that is no lease, so no wait frees it. */
export class NameTakenError extends Error {
  readonly takenName: string;
  readonly container: string;
}

/** The type of a process warning about the container of a call that failed, which the engine did not remove. */
export class DockerLeaseWarning extends Error {
  readonly code = 'ZUKHRUF_DOCKER_LEASE_REMOVE_FAILED';
  readonly detail: string;
}

export { LeaseLostError } from '@zukhruf/lease';
```

`signal` of the options ends a wait, not a lease that was given. `@zukhruf/docker` gets one new method for this package, `container.rename(name)`, the request `POST /containers/{id}/rename` of the Engine API. A taken name rejects with its `NameConflictError`.

## Now, later, never

| Now                                                          | Later                                                                                                                             | Never                                                                                      |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `hold`, `acquire`, `tryAcquire`, `released`, the loss signal | A call that gives a lease up by closing its connection, with no wait for the engine, which the reaper package needs first (#9632) | Fencing tokens, order of arrival, permits, a time to live, pulls, cleanup of other objects |

## Documentation

- [Copied code](./docs/copied-code.md)
- [ADR 0001: A lease that ends with its process is a package on top of the Docker client](./docs/adr/0001-a-lease-that-ends-with-its-process-is-a-package-on-top-of-the-docker-client.md)
- [ADR 0002: A lease gets its name only once it runs](./docs/adr/0002-a-lease-gets-its-name-only-once-it-runs.md)
- [ADR 0003: The container of a lease stops with SIGKILL](./docs/adr/0003-the-container-of-a-lease-stops-with-sigkill.md)
- [ADR 0004: A lease never keeps its process running](./docs/adr/0004-a-lease-never-keeps-its-process-running.md)

## Development

```sh
npx nx run docker-lease:build
npx nx run docker-lease:test
npx nx run docker-lease:typecheck
```

The tests need a Docker engine on a Unix socket. `src/docker-leases.ts` has the calls, `src/lease-container.ts` has the container with its script, and `src/docker-lease.ts` has the lease that a caller gets.
