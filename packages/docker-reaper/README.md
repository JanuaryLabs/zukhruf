# @zukhruf/docker-reaper

> **Design for review.** This folder is the API on paper, with no code and no `package.json`. It was written on 2026-12-22 for backlog #5785, from the probes of that day and the paper of 2026-11-26 on a reaper with no time limits. The name, the API and the idle time wait for the owner's review.

Make sure that what a process creates on a Docker engine goes when the process ends, for any reason, SIGKILL too, and that a container which many processes share goes when nobody used it for a time.

Two things do the work. The **kernel** ends the containers: they run in the process namespace of the lease of their owner, or of the keeper that a shared container has. A **reaper** removes what the kernel does not know: volumes, networks, images, and what a process made inside a container that it shares, such as a database.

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
});
```

## Start a container that ends with this process

`owner.container()` gives the body back with what ties it to the process. The caller creates and starts it as before.

```ts
const body = await owner.container({ Image: 'postgres:18-alpine' });
await using postgres = await docker.containers.create(body);
await postgres.start();
```

An image that must be the first process of its container, such as one with s6 or systemd, takes `{ firstProcess: true }`. It keeps a namespace of its own, and the reaper removes it.

## Create a volume, a network or an image that goes with this process

```ts
const Labels = await owner.labels();
const data = await docker.volumes.create({ Labels });
```

A tool that creates objects itself takes the same labels, for example Docker Compose.

## Undo a change inside a container that others share

A step is a command that the reaper runs in a container when the process ended first.

```ts
await using step = await owner.undoIn(server, [
  'sh',
  '-c',
  'dropdb --if-exists --force test_42',
]);
await createDatabase('test_42');
```

The step exists on the engine before `undoIn()` resolves, so a process that is killed just after the create leaves nothing. Its disposal runs the command and removes the step.

## Share a container between processes

```ts
await using server = await owner.reuse(
  { Image: 'postgres:18-alpine' },
  { idle: 15 * 60 * 1000 },
);
```

Each process that asks for the same body gets the same container. It stays while one of them uses it, and goes `idle` milliseconds after the last one ended.

## What happens underneath

| Call                    | On the engine                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First use of the owner  | One lease of `@zukhruf/docker-lease`                                                                                                                                      |
| `container()`           | Adds `PidMode: container:<lease>`, `AutoRemove` and the labels. No reaper starts                                                                                          |
| `labels()`, `undoIn()`  | The first call starts the reaper of this owner. A process that needs neither has no reaper                                                                                |
| `undoIn()`              | Creates a volume that carries the command and the id of the container, before the caller makes its change                                                                 |
| `reuse()`               | Finds or starts a keeper and the container in the keeper's namespace, then holds a lease on it                                                                            |
| The owner ends          | The kernel ends its containers and the engine removes them. The reaper runs the steps, then removes containers, networks, volumes and images with the labels, then itself |
| Nobody uses a container | The keeper waits `idle`, gives up its name, looks once more for a user, and ends. The kernel ends the container with it                                                   |
| A reaper was killed     | The next reaper on the engine, of any owner, also removes what belongs to an owner with no lease                                                                          |

## Measured

On devbox, Docker Engine 29.9.3, 2026-12-22. Reports: `~/.claude/scratch/research/owned-containers-pid-namespace.md` and `reaper-idle-shared-servers.md`.

| What                                                                                                                        | Result                                                  |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Postgres, SQL Server, MySQL, MariaDB, ClickHouse, Docker in Docker: SIGKILL of the owner to no container left (3 runs each) | 150 to 287 ms                                           |
| 30 containers of one owner                                                                                                  | gone in 1.8 to 2.1 s                                    |
| An owner killed during 20 starts (12 runs)                                                                                  | 0 left within 1.3 s                                     |
| A new user in the moment in which a shared container ends                                                                   | 0 of 65 uses lost; 14 of 66 without the keeper's rename |
| A keeper that waits                                                                                                         | 9.0 MiB, no CPU in 10 s, starts in 100 ms               |

## Errors and limits

- Processes of containers of one owner see each other. With the same user id, one can signal another and read its environment. Give `{ firstProcess: true }` to a container that must not be seen.
- `HostConfig.Init` has no effect in a shared namespace. The shell of the lease reaps the orphans: 1,000 of them left no zombie.
- A reaper works for at most 10 minutes after its owner ended. What is left then belongs to the next reaper. No single call has a time limit.
- A container that never started stays until a reaper runs. It uses no memory.

## What the package does not do

- **It knows no database.** The caller gives the command.
- **It pulls no image.** A missing image rejects with `ImageNotFoundError` of `@zukhruf/docker`.
- **It waits for no readiness.** `@zukhruf/testing` does that for its servers.
- **It locks nothing.** Use `@zukhruf/docker-lease` or `@zukhruf/mutex`.

## Who will use it

| Consumer                       | What it replaces                                                                                           | Record                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------ |
| `@zukhruf/testing`             | The reaper with its script of about 390 lines, its database and login records, the sweep of shared servers | #5852 to #5858, #7411    |
| The tests of `@zukhruf/docker` | Their copy of that reaper, once they have a project of their own                                           | #5575                    |
| finetuning                     | The removal of containers of dead processes at the next start                                              | to file with the release |
| Meddit's test stack            | The owner record of a Compose project                                                                      | #6605                    |

## The same concepts in other systems

| Concept              | Other systems                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Reaper               | `Reaper` and Ryuk of Testcontainers. Ryuk removes by label too, and has no shared containers with an end                                                           |
| Owner                | `ownerReferences` of Kubernetes; an object whose owner is gone is garbage                                                                                          |
| Keeper               | The sandbox of a Kubernetes pod, whose end ends the pod; the idle exit of a systemd service, of Gradle's and of Bazel's server                                     |
| The shared namespace | `shareProcessNamespace` of Kubernetes and `--share pid` of Podman, both off by default because containers of different trust share a pod. One test process has one |

## API

```ts
export interface DockerOwnerOptions {
  docker: Docker;
  images: {
    /** `sh`, `cat`, `head` and `timeout`, for leases. */
    lease: string;
    /** The Docker CLI and `sh`, for reapers and keepers. */
    reaper: string;
  };
}

/** What this process creates on one engine goes when the process ends or disposes the owner. */
export class DockerOwner implements Lease, AsyncDisposable {
  constructor(options: DockerOwnerOptions);
  /** Aborts when the engine lost the owner, for example at its restart. */
  readonly signal: AbortSignal;
  container(
    body: EngineApi.ContainerCreateRequest,
    options?: CancelOptions & { firstProcess?: boolean },
  ): Promise<EngineApi.ContainerCreateRequest>;
  labels(options?: CancelOptions): Promise<Readonly<Record<string, string>>>;
  undoIn(
    container: Container,
    command: readonly string[],
    options?: CancelOptions,
  ): Promise<UndoStep>;
  reuse(
    body: EngineApi.ContainerCreateRequest,
    options: CancelOptions & { idle: number },
  ): Promise<SharedContainer>;
  [Symbol.asyncDispose](): Promise<void>;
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

| Now                                                                                          | Later                                     | Never                                                       |
| -------------------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------- |
| The API above, folders of the engine's host through `undoIn` in a container that mounts them | A list of what an owner has on the engine | Databases, readiness, pulls, locks, limits on memory or CPU |

## Documentation

- [ADR 0001: The kernel ends the containers of an owner, and a reaper removes only the rest](./docs/adr/0001-the-kernel-ends-the-containers-of-an-owner-and-a-reaper-removes-only-the-rest.md)
- [ADR 0002: A reaper has one owner, ends each step on its answer, and leaves the rest to the next reaper](./docs/adr/0002-a-reaper-has-one-owner-ends-each-step-on-its-answer-and-leaves-the-rest-to-the-next-reaper.md)
- [ADR 0003: A shared container has a keeper that ends it when nobody used it for a time](./docs/adr/0003-a-shared-container-has-a-keeper-that-ends-it-when-nobody-used-it-for-a-time.md)
- [ADR 0004: A change inside a shared container is undone by a command that its owner records first](./docs/adr/0004-a-change-inside-a-shared-container-is-undone-by-a-command-that-its-owner-records-first.md)
