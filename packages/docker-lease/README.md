# @zukhruf/docker-lease

> **Design for review.** This folder is the API on paper, with no code and no `package.json`. It was written on 2026-12-22 for backlog #8564. The owner decided on that day that this is a package of its own, on top of `@zukhruf/docker`. The name and the API wait for his review.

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

`hold()` gives a lease with no name. Another process finds it by its labels, and its container is gone soon after this process ends.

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

`released()` waits until no process has the name, and does not take it.

```ts
await leases.released('example-migrate', { signal });
```

## What happens underneath

| Call                 | On the engine                                                                                                                                                                                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hold()`             | Creates the container with no name of its own, attaches, starts it, and reads its first byte: the lease runs                                                                                                                                                                              |
| `acquire(name)`      | Does what `hold()` does, then renames the container to `name`. When the name is taken, it waits for the end of the container that has it and renames again. The waiter keeps its own running container meanwhile ([ADR 0002](./docs/adr/0002-a-lease-gets-its-name-only-once-it-runs.md)) |
| `tryAcquire(name)`   | Looks for the name first, and starts nothing when it is taken. Else as `acquire()`, with one rename                                                                                                                                                                                       |
| `released(name)`     | Finds the container by its name, waits for its end by its id, and removes it when the engine did not                                                                                                                                                                                      |
| Disposal of a lease  | Removes the container by its id, so it never removes the lease of a later owner                                                                                                                                                                                                           |
| The process ends     | The kernel closes the connection, `cat` ends, and the engine removes the container                                                                                                                                                                                                        |
| The machine vanishes | The container writes one byte each 15 s, so the kernel of the engine's host ends the dead connection ([root ADR 0012](../../docs/adr/0012-a-holder-on-a-docker-engine-writes-a-keep-alive-byte-each-15-seconds-so-the-engine-host-ends-the-connection-of-a-holder-that-went-away.md))     |

## Errors

| Error                | When                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `LeaseLostError`     | The reason of `lease.signal`: the lease ended before its disposal. It is the class of `@zukhruf/lease`                    |
| `ImageNotFoundError` | The engine does not have `image`. The package never pulls. It is the class of `@zukhruf/docker`; pull the image and retry |
| `Error`              | The image has no `sh`, `cat`, `head` or `timeout`. The message names the image                                            |

## What the package does not do

- **It gives no fencing token and no order of arrival.** A process that stopped for a while can still write after it lost its lease. `@zukhruf/mutex` gives a token, an order and a heartbeat.
- **It removes no other object of a dead process.** A lease tells that its owner ended. A cleanup of its containers, volumes and networks is another package.
- **It has no time to live.** A lease ends with its owner, not after a time.
- **It does not remove a container that never started.** A process that is killed between the create and the start leaves one. It has no name of the caller, so it blocks nobody, and it runs nothing. Find it by its labels and the status `created`.

## Who will use it

| Consumer              | How                                                                          | Record              |
| --------------------- | ---------------------------------------------------------------------------- | ------------------- |
| `@zukhruf/mutex`      | The claim of `DockerEngineStore`; the store adds the token and the heartbeat | #8564, #3147, #6210 |
| `@zukhruf/testing`    | The process lease of a shared server and the creator lease of a reaper       | #8564               |
| The reaper package    | It watches the lease of a process, and cleans up at its end                  | #5785               |
| `@deepagents/sandbox` | One build of a sandbox template at a time                                    | #9147               |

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

export { LeaseLostError } from '@zukhruf/lease';
```

`signal` of the options ends a wait, not a lease that was given. `@zukhruf/docker` gets one new method for this package, `container.rename(name)`, the request `POST /containers/{id}/rename` of the Engine API. A taken name rejects with its `NameConflictError`.

## Now, later, never

| Now                                                          | Later                                                       | Never                                                                                      |
| ------------------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `hold`, `acquire`, `tryAcquire`, `released`, the loss signal | What the reaper package needs, if its own paper finds a gap | Fencing tokens, order of arrival, permits, a time to live, pulls, cleanup of other objects |

## Documentation

- [ADR 0001: A lease that ends with its process is a package on top of the Docker client](./docs/adr/0001-a-lease-that-ends-with-its-process-is-a-package-on-top-of-the-docker-client.md)
- [ADR 0002: A lease gets its name only once it runs](./docs/adr/0002-a-lease-gets-its-name-only-once-it-runs.md)
- [ADR 0003: The container of a lease stops with SIGKILL](./docs/adr/0003-the-container-of-a-lease-stops-with-sigkill.md)
- [ADR 0004: A lease never keeps its process running](./docs/adr/0004-a-lease-never-keeps-its-process-running.md)
