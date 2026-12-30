# @zukhruf/docker-reaper

Make sure that what a process creates on a Docker engine goes when the process ends, for any reason, SIGKILL too, and that a container which many processes share goes with its last user.

Three things do the work. The **kernel** ends the containers: each one runs in the process namespace of a lease of its own, or of the keeper that a shared container has. A **reaper** removes what the kernel does not know: volumes, networks, images, folders of the engine's host, and what a process made inside a container that it shares, such as a database. Until the reaper works, a **guard** on this machine removes what a killed start created and never started.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```ts
import { Docker } from '@zukhruf/docker';
import { DockerOwner } from '@zukhruf/docker-reaper';

const docker = await Docker.connect({
  clock: globalThis,
  environment: process.env,
});
await using owner = new DockerOwner({
  docker,
  images: { lease: 'busybox:1.37.0', reaper: 'docker:28.5.2-cli' },
  clock: globalThis,
});
```

## Start a container that ends with this process

`owner.container()` creates the container. The caller starts it, and its disposal removes it.

```ts
await using postgres = await owner.container({ Image: 'postgres:18-alpine' });
await postgres.container.start();
```

The body gets `AutoRemove`, so the container is gone once it stops, with its output and its exit code. Attach before the start to keep them.

An image that must be the first process of its container, such as one with s6 or systemd, takes `{ firstProcess: true }`. So does a container that stops and starts again or has a restart policy, because Docker refuses a restart policy together with `AutoRemove`. Such a container has no `AutoRemove`, and the reaper removes it.

The object has a `signal`. It aborts with `LeaseLostError` when the owner is lost or disposed, and when the lease of the container ends before its program. It does not abort when the program ends by itself or when you dispose the object.

## Create a volume, a network or an image that goes with this process

```ts
const Labels = await owner.labels();
const data = await docker.volumes.create({ Labels });
```

A tool that creates objects itself takes the same labels, for example Docker Compose. The promise resolves only when the reaper answered, so nothing with these labels exists before something can remove it.

A package that creates objects for you takes only the owner: `owner.docker` is the client of its engine, so the two cannot be on different engines.

A container of another owner can be on such a network. The reaper disconnects it and removes the network. The container keeps running and keeps its other networks.

## Remove a folder of the engine's host

```ts
await using folder = await owner.folder('/tmp/test-42');
```

The reaper removes the folder after the containers of the owner, which can write to it. It records the folder on the engine first, as an undo step does, so call `folder()` before you make the folder. The disposal of the step removes the folder at once and does not wait for the containers. What is mounted in the folder is detached and keeps its content.

## Undo a change inside a container that others share

A step is a command that the reaper runs in a container when the process ended first.

```ts
await using step = await owner.undoIn(server.container, [
  'sh',
  '-c',
  'dropdb --if-exists --force test_42',
]);
await createDatabase('test_42');
```

The step exists on the engine before `undoIn()` resolves, so a process that is killed just after the create leaves nothing. Its disposal runs the command and removes the step.

## Share a container between processes

```ts
await using server = await owner.reuse({ Image: 'postgres:18-alpine' });
await server.container.start();
```

Each process that asks for the same body gets the same container. The caller starts it, as with `container()`, and a second start is no error. It ends with its last user. When the container does not answer, remove it: the next call creates a new one. That ends it for its other users too. When a container of something else has the name of the keeper, the call rejects with `NameTakenError`.

A shared container runs beside its keeper, which can use the engine. Its root cannot reach that, unless the body asks for `SYS_PTRACE`, for all capabilities or for `Privileged`.

## What happens underneath

| Call                                      | On the engine                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First use of the owner                    | Starts the guard, a small process of Node.js on this machine that ends when the reaper answers. Then one lease of `@zukhruf/docker-lease`, the lease of the owner, and its reaper. The call waits until the reaper proved that its socket reaches this engine. A process that never uses the owner makes no call to the engine                                                                             |
| `container()`                             | Starts one more lease, for this container alone, then creates the container with `PidMode: container:<that lease>`, `AutoRemove` and the labels. The lease ends with the container                                                                                                                                                                                                                         |
| `undoIn()`                                | Creates a volume that carries the command and the id of the container, before the caller makes its change                                                                                                                                                                                                                                                                                                  |
| `folder()`                                | Creates a volume that carries the path, before the caller makes the folder. The reaper, or the disposal of the step, starts a container that mounts the parent of the folder and removes it                                                                                                                                                                                                                |
| `reuse()`                                 | Takes a lease that names the request, and only then finds or starts the keeper, and finds or creates the container in the keeper's namespace. In the other order the keeper could end between the look and the lease                                                                                                                                                                                       |
| The owner ends                            | The kernel ends its containers and the engine removes them. The reaper runs the steps and removes the containers, networks and volumes with the labels, all beside each other. It disconnects a container of another owner from such a network first. It removes the images about 2 s later, and a folder once no container of the owner is left. Then it removes itself. The process does not wait for it |
| Nobody uses a container                   | The keeper gives up its name at once, looks once more for a user, and ends. The kernel ends the container with it                                                                                                                                                                                                                                                                                          |
| A reaper was removed, or could not finish | While the owner lives, it starts a new reaper. After its end, the next reaper on the engine, of any owner, starts a new one for it, which runs its steps and removes its objects                                                                                                                                                                                                                           |

The leases, the reapers and the keepers have no network, so they never wait for the engine, which sets up and removes the networks of containers one by one.

## Measured

On devbox, Docker Engine 29.9.3, 2026-12-22. Reports: `~/.claude/scratch/research/owned-containers-pid-namespace.md` and `reaper-idle-shared-servers.md`.

| What                                                                                                                        | Result                                                  |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Postgres, SQL Server, MySQL, MariaDB, ClickHouse, Docker in Docker: SIGKILL of the owner to no container left (3 runs each) | 150 to 287 ms                                           |
| 10 Postgres of one owner at once, each with a lease of its own (2 runs): start                                              | 279 to 307 ms, 190 to 195 ms with no lease              |
| The same 10 after a SIGKILL of the owner                                                                                    | gone in 1.2 s. Each saw its own 9 processes only        |
| 30 containers in the namespace of one lease                                                                                 | gone in 1.8 to 2.1 s                                    |
| An owner killed during 20 starts in one namespace (12 runs)                                                                 | 0 left within 1.3 s                                     |
| A lease                                                                                                                     | 2.7 MiB, and about 10 MiB for its shim on the host      |
| A new user in the moment in which a shared container ends                                                                   | 0 of 65 uses lost; 14 of 66 without the keeper's rename |
| A keeper that waits                                                                                                         | 9.0 MiB, no CPU in 10 s, starts in 100 ms               |

## Errors and limits

- When the connection of the process to the engine is cut, its containers end, the reaper removes its other objects, `signal` aborts with the reason, and each later call rejects with `LeaseLostError`. Make a new owner to go on.
- A process that is killed while its owner starts leaves nothing either: the guard, which outlives it, removes a container that was created and never started ([ADR 0005](./docs/adr/0005-a-guard-on-the-host-removes-what-a-killed-start-created-and-never-started.md)). What ends the guard too, such as the end of the container that the process runs in, leaves that container for the next reaper on the engine.
- An abort of `signal` in the options ends the wait of that caller only, and leaves no object without an owner. An error names the step that did not finish.
- A disposal of an undo step whose command fails rejects and keeps the step, so the reaper tries it again.
- An argument of an undo command that has 128 KiB or more rejects with a `RangeError`, because Linux starts no program with it. So does a folder that is not an absolute path, that is a root, that is a UNC path, or that has a zero byte or a CR LF in its path. A path that starts with a drive letter, such as `C:\Temp\x`, is one of a Windows host (not proven on one yet, #2753).
- The client `docker` must live longer than the owner. A call that waits keeps the process running until it settles. Leases, containers and everything in the background do not.
- `HostConfig.Init` has no effect in the namespace of a lease. Inside the container, process 1 is the lease. The shell of the lease reaps the orphans: 1,000 of them left no zombie.
- A reaper works for at most 10 minutes after its owner ended. For what is left then, the next reaper on the engine starts a new one. No single call has a time limit.
- An undo step of a stopped container waits, because no command runs in it. The next reaper on the engine undoes the change once the container runs again, and removes the step once the container is gone. A reaper that leaves only such a step removes itself.
- A reaper that left something else keeps its stopped container, and its log names each object with the last answer of the engine. A later reaper of the same owner takes its place, and goes with the last leftover.
- An image tag has no label, so `labels()` does not cover it.

## How an owner gives its leases up

The disposal of a lease of `@zukhruf/docker-lease` waits until the engine confirms the end, as most lease clients do. On an engine that does not answer it waits with no limit. So the disposal of an owner uses `lease.abandon()`, which only closes the connection, as `Orphan` beside `Close` in etcd (#9632).

## What the package does not do

- **It knows no database.** The caller gives the command.
- **It pulls no image.** A missing image rejects with `ImageNotFoundError` of `@zukhruf/docker`.
- **It waits for no readiness.** `@zukhruf/testing` does that for its servers.
- **It locks nothing.** Use `@zukhruf/docker-lease` or `@zukhruf/mutex`.

## Who uses it, and who will

| Consumer                            | What it replaces                                                                                                                                                                                                                                                                               | Record                              |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `@zukhruf/testing`                  | In use since 2026-12-23 for all that a test process creates, and for its shared servers ([ADR 0060](../testing/docs/adr/0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md)). It replaced a reaper with a script of about 390 lines, and the sweep of shared servers | #5739, #5785, #5852, #5854 to #5858 |
| `@zukhruf/compose-stack`            | Nothing, it is a new package: the labels of its `DockerOwner` are on each service, network, volume and built image of a stack, and it runs on `owner.docker` ([ADR 0006](../compose-stack/docs/adr/0006-the-owners-labels-remove-the-stack-of-a-killed-process.md))                            | #6585                               |
| a backend of `@zukhruf/nx:node-app` | The process harness of `@zukhruf/process`: `src/testing/stack.ts` of each generated backend makes a `DockerOwner` for the stacks of its tests (nx ADR 0043, decision 12)                                                                                                                       | #11645, #11416                      |
| semantic-layer's server tests       | In use since 2026-12-24: one `DockerOwner` for each test process owns its stacks of `@zukhruf/compose-stack`                                                                                                                                                                                   | semantic-layer #9900                |
| The tests of `@zukhruf/docker`      | In use since 2026-12-29 in `packages/docker-tests`, the project of the tests that use a real engine: one `DockerOwner` for each test process. It replaced their copy of that reaper                                                                                                            | #5575, #9631                        |
| finetuning                          | The removal of containers of dead processes at the next start                                                                                                                                                                                                                                  | to file with the release            |
| Meddit's test stack                 | The owner record of a Compose project                                                                                                                                                                                                                                                          | #6605                               |

## The same concepts in other systems

| Concept              | Other systems                                                                                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reaper               | `Reaper` and Ryuk of Testcontainers. Ryuk removes by label too, and has no shared containers with an end                                                                                 |
| Owner                | `ownerReferences` of Kubernetes; an object whose owner is gone is garbage                                                                                                                |
| Keeper               | The sandbox of a Kubernetes pod, whose end ends the pod; `StopWhenUnneeded=` of systemd, which ends a unit when no other unit needs it                                                   |
| The shared namespace | `shareProcessNamespace` of Kubernetes and `--share pid` of Podman, both off by default because containers of different trust share a pod. Here a container shares it only with its lease |

## API

```ts
export interface DockerOwnerOptions {
  docker: Docker;
  images: {
    /** `sh`, `cat`, `head`, `timeout` and `mkfifo`, for leases. */
    lease: string;
    /** The Docker CLI and the tools of BusyBox, as `docker:<version>-cli` has them, for reapers, keepers and the helper that removes a folder. */
    reaper: string;
  };
  /** On each object, to tell whose leftover it is, for example the repository. */
  labels?: Readonly<Record<string, string>>;
  /** What the pauses of the owner and the time that a reaper ran count on: `globalThis`, or a fake clock in a test. */
  clock: Clock;
}

/** What this process creates on one engine goes when the process ends or disposes the owner. */
export class DockerOwner implements Lease, AsyncDisposable {
  constructor(options: DockerOwnerOptions);
  /** The client of the engine that this owner is on. The caller of the constructor owns it. */
  readonly docker: Docker;
  /** Aborts with the reason when the owner ended: its connection was cut, or its reaper failed three times. */
  readonly signal: AbortSignal;
  container(
    body: ContainerCreateRequest,
    options?: CancelOptions & { firstProcess?: boolean },
  ): Promise<LeasedContainer>;
  /** Resolves when the reaper answered. */
  labels(options?: CancelOptions): Promise<Readonly<Record<string, string>>>;
  undoIn(
    container: Container,
    command: readonly string[],
    options?: CancelOptions,
  ): Promise<UndoStep>;
  /** The reaper removes the folder of the engine's host after the containers of the owner, and the disposal of the step at once. */
  folder(path: string, options?: CancelOptions): Promise<UndoStep>;
  reuse(
    body: ContainerCreateRequest,
    options?: CancelOptions,
  ): Promise<SharedContainer>;
  /** Gives the leases up. Does not wait for the engine. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** A created container of this process. Its disposal removes it and ends its lease. */
export interface LeasedContainer extends Lease, AsyncDisposable {
  readonly container: OwnedContainer;
}

export interface UndoStep extends AsyncDisposable {
  /** Removes the step and keeps the change. */
  keep(): Promise<void>;
}

/** A container that this process uses with others. Its disposal ends the use, not the container. */
export interface SharedContainer extends Lease, AsyncDisposable {
  readonly container: Container;
}
```

## Now, later, never

| Now           | Later                                                                                                                                                                           | Never                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| The API above | Image tags, removed by their name and never by the id of the image. A time to live and a time to idle for a shared container (#7411). A list of what an owner has on the engine | Databases, readiness, pulls, locks, limits on memory or CPU |

## Documentation

- [ADR 0001: The kernel ends the containers of an owner, and a reaper removes only the rest](./docs/adr/0001-the-kernel-ends-the-containers-of-an-owner-and-a-reaper-removes-only-the-rest.md)
- [ADR 0002: A reaper has one owner, ends each step on its answer, and leaves the rest to the next reaper](./docs/adr/0002-a-reaper-has-one-owner-ends-each-step-on-its-answer-and-leaves-the-rest-to-the-next-reaper.md)
- [ADR 0003: A shared container has a keeper that ends it with its last user](./docs/adr/0003-a-shared-container-has-a-keeper-that-ends-it-with-its-last-user.md)
- [ADR 0004: A change inside a shared container is undone by a command that its owner records first](./docs/adr/0004-a-change-inside-a-shared-container-is-undone-by-a-command-that-its-owner-records-first.md)
- [ADR 0005: A guard on the host removes what a killed start created and never started](./docs/adr/0005-a-guard-on-the-host-removes-what-a-killed-start-created-and-never-started.md)
