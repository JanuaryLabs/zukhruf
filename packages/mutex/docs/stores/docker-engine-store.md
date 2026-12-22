# DockerEngineStore

A network lock store that uses a container on one Docker engine as the lock. Each process on each machine that reaches the engine shares the locks. The engine reserves a container name for one container only, so the container of a key is its lock. The container lives only while the connection of its holder lasts.

| Reach   | Order                                                                                                              | Holder stops                                    | Token source                                                |
| ------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- | ----------------------------------------------------------- |
| Network | First come, first served in one process; no order between processes: the first rename after a release gets the key | Released when the connection of its holder ends | The higher of the engine time and a ladder of named volumes |

## What

Each held key has one **claim**: a container whose name the store makes from the key. The claim is a lease of [`@zukhruf/docker-lease`](../../../docker-lease/README.md): its holder runs an exec in it and keeps the connection of that exec open. When the connection ends, the exec ends. The first process of the claim waits for that end and exits, and the engine removes the claim. To release the key, the holder removes its claim. The store adds the queue of the callers in one process, the [heartbeat](#the-heartbeat) and the [token](#the-token). It does not connect by itself. You give it a `Docker` client of `@zukhruf/docker`, and the store sends each request through that client ([ADR 0022](../adr/0022-a-database-lock-store-takes-its-session-from-the-caller.md) has the same rule for a database). `@zukhruf/docker` and `@zukhruf/docker-lease` are optional peer dependencies of the mutex, so install both:

```sh
npm install @zukhruf/mutex @zukhruf/docker @zukhruf/docker-lease
```

```ts
import { Docker } from '@zukhruf/docker';
import { Mutex } from '@zukhruf/mutex';
import { DockerEngineStore } from '@zukhruf/mutex/docker';

await using docker = await Docker.connect({
  clock: globalThis,
  environment: process.env,
});

const mutex = new Mutex(
  new DockerEngineStore({
    docker,
    image: 'alpine:3',
    namespace: 'ci-cleanup',
    heartbeatInterval: 5_000,
    clock: globalThis,
  }),
);
```

## Why

Some machines share no database, but they share one Docker engine. For example, test runs on many CI machines start their containers on one engine over SSH, and a cleanup of these containers must run one at a time. The lock must be where the shared thing is. The Docker engine already has the three parts of a lock: it gives a name to one container only, it ends a container when its input ends, and it tells a caller when a container ends. Thus no caller must find or remove a holder that stopped, and no other server is necessary. See [ADR 0021](../adr/0021-a-lock-store-can-reach-every-machine-that-reaches-one-server.md) and [ADR 0026](../adr/0026-a-docker-engine-key-is-a-named-container-that-lives-while-its-holder-attaches.md).

## When

- Processes on more than one machine write to a thing that one Docker engine has, for example its containers or volumes.
- These processes already reach that engine through `@zukhruf/docker`.
- Holder processes can crash, and you want no manual cleanup.

## When not

- All callers are on one host. A [host lock store](../concepts/reach.md) needs no engine and no round trip.
- The callers share a Postgres database. [PostgresStore](./postgres-store.md) grants a key in one round trip. This store sends approximately nine requests one after the other for each grant, and over SSH a create, an attach and a start alone take approximately 1 second (see [Evidence](#evidence)).
- Waiters must get the key in the order in which they asked. Between processes, this store has no order.

## How it works

**The names of a key.** A container name accepts only `[a-zA-Z0-9][a-zA-Z0-9_.-]*`, but a key can be any text. Thus the store calculates the SHA-256 digest of the UTF-16 code units of the key, as `PostgresStore` does, and writes it as 64 hexadecimal digits. The claim is `<namespace>-<digest>`. The rung `n` of the token ladder is the volume `<namespace>-<digest>-token-<n>`. Each claim has the labels `zukhruf.mutex.namespace` and `zukhruf.mutex.key`, with the key as text. Each rung has the labels `zukhruf.mutex.namespace` and `zukhruf.mutex.token`, with the digest. Each claim and each rung also has the labels of the `labels` option. The store writes its own labels after them, so the caller cannot change them ([ADR 0029](../adr/0029-a-docker-engine-store-marks-its-claims-and-rungs-with-the-labels-of-the-caller.md)). The engine accepted a name of 90 characters for a container and for a volume.

**The claim.** The store gets the claim from `DockerLeases` of `@zukhruf/docker-lease`, with the `image` option and these labels:

```ts
{
  ...options.labels,
  'zukhruf.mutex.namespace': namespace,
  'zukhruf.mutex.key': key,
}
```

The package adds its own label, `dev.zukhruf.docker-lease`, which marks each lease. The package owns the body of the container and its command, with the keep-alive byte each 15 s of [root ADR 0012](../../../../docs/adr/0012-a-holder-on-a-docker-engine-writes-a-keep-alive-byte-each-15-seconds-so-the-engine-host-ends-the-connection-of-a-holder-that-went-away.md). The image must have `sh`, `cat`, `head`, `timeout` and `mkfifo` on its `PATH`.

**Acquire.**

1. Callers in one process first line up in a queue in memory, in the order of their calls, as in `PostgresStore`. Only the first caller in that queue continues. Thus one process has at most one waiting container for each key.
2. The caller calls `acquire(name, { signal })` of `DockerLeases`. The package creates a container with no name of the store, attaches, and starts it. It starts the exec that holds the container, closes the attach, and looks that the engine lists the exec. Then it renames the container to the name of the claim. The engine gives a name to one container only, so a rename to a taken name fails, and the caller waits (see [Waiting](#waiting)).
3. The caller mints the fencing token (see [The token](#the-token)).
4. The caller confirms the claim: it asks `lease.isHeld()` of `@zukhruf/docker-lease`. If the claim does not run, or the engine does not list the exec of the caller, the caller lost it during the mint, and the token goes to nobody. The caller goes back to step 2.
5. The store makes its own `LeaseController` and starts the [heartbeat](#the-heartbeat).

**Release.** The holder disposes the lease, which removes the claim by its ID. The ID, not the name, so that a release never removes the claim of a later holder. Then each waiter of the key continues, and the next caller in the in-process queue continues.

### Waiting

A waiter has a container of its own that runs. It waits for the end of the container that has the name, by the ID of that container, and then renames its own container. The wait by ID has no gap: the waiter opens the events of that container first, and then looks at it. No step waits for a time, because a container gets the name only once it runs, so the container that has the name runs or has ended ([docker-lease ADR 0002](../../../docker-lease/docs/adr/0002-a-lease-gets-its-name-only-once-it-runs.md)). A paused claim can have a live holder, so a waiter waits for its end too.

A restart of the daemon with `live-restore` leaves the claim of a dead holder running. The waiter sees that no exec holds it, removes it by its ID, and takes the name ([docker-lease ADR 0005](../../../docker-lease/docs/adr/0005-the-owner-holds-its-lease-by-an-exec-because-an-engine-forgets-an-attach-at-its-restart.md)).

The first rename that the engine receives after the release gets the key. The other waiters wait again. Thus the key has no order between processes, and a waiter can wait for a long time if other waiters always rename first.

Each waiter keeps one running container while it waits: 1.7 MiB and 6 processes (one reading, 2026-12-22). That container has the labels of the store and no name of the store.

A cancel aborts the signal of the wait. The call closes the connection of its container and rejects at once with `signal.reason`, also when the engine stopped answering; the engine then removes the container by itself.

### An ended claim

`AutoRemove` makes the engine remove the claim when `cat` exits. If that removal fails, the claim stays on the engine in the state `exited` or `dead`, and its name stays taken. A waiter removes such a claim by its ID and then takes the name. `isHeld` gives `false` for it.

### A name that is no claim

A container can have the name of a claim and not the label `dev.zukhruf.docker-lease`. It is no lease, for example the claim of a version of this store from before 2026-12-22, or a container of other software. `acquire` and `tryAcquire` then reject with `NameTakenError` of `@zukhruf/docker-lease`, and the store does not touch that container. Its `takenName` is the name, and its `container` is the ID. This can never give a key to two holders. Stop the holder or remove the container, and acquire the key again. Thus stop each process with an older version of the store before a new one uses the same `namespace`.

### The heartbeat

A holder must know when its claim ends. The connection of the holder tells it in most cases: when `cat` exits or the connection ends, the signal of the lease of `@zukhruf/docker-lease` aborts. The store then aborts the signal of the lease of the key with `LeaseLostError`, whose `subject` is the key ([ADR 0013](../adr/0013-a-lost-lease-aborts-the-signal-of-the-lease.md)).

A connection that stops silently tells nothing. Thus the holder also inspects its claim by ID each `heartbeatInterval` milliseconds, with a time limit of `heartbeatInterval`. If the claim is gone, if it does not run, if the engine does not know the exec of the holder any more, if the inspect fails, or if no answer arrives in time, the lease is lost. The store then removes its claim by ID, so that a claim that still runs does not keep the waiters waiting. Nobody waits for that removal. When the engine is out of reach (`ConnectionFailedError`) or the client was disposed (`ClientDisposedError`), the claim stays until the connection of its holder ends. Any other failure of the removal is a process warning (`process.emitWarning`). A late inspect acquires nothing, so a heartbeat that timed out leaves nothing behind.

The heartbeat asks the engine whether this holder still has its claim: the claim runs, and the engine lists the exec that holds it. While it does, no other caller can get the key, also when the connection is slow.

The heartbeat also keeps the process running: a lease of `@zukhruf/docker-lease` never does ([its ADR 0004](../../../docker-lease/docs/adr/0004-a-lease-never-keeps-its-process-running.md)), but the timer of the heartbeat does. Thus a process whose only work is a held key runs until it releases or loses the key.

`heartbeatInterval` is the longest time that a holder can work after its claim ended, before its signal aborts. Until then, only the [fencing token](../concepts/fencing-tokens.md) protects the resource.

### The token

The Docker engine has no counter. Thus the tokens come from a ladder of named volumes, one rung for each grant. The engine gives a volume name to one volume only, as it does for a container name. This is the rule of the Delta Lake transaction log: each commit writes the file of the next version, and the storage refuses a second file with the same version ("mutual exclusion": put-if-absent, [Delta Lake protocol](https://github.com/delta-io/delta/blob/master/PROTOCOL.md)). See [ADR 0027](../adr/0027-docker-engine-tokens-come-from-a-ladder-of-named-volumes.md).

The engine can lose the ladder, for example after `docker volume prune -a` or a wipe of the engine. Then a ladder alone starts again at 1, and a fenced resource accepts the writes of a stale holder with the highest old token. Thus the lowest token that a mint gives is the engine time: the `SystemTime` of `GET /info`, in microseconds since 1970, read after the claim has its name. This is a hybrid logical clock (Kulkarni et al., OPODIS 2014). See [ADR 0028](../adr/0028-a-docker-engine-token-is-the-higher-of-the-engine-time-and-the-ladder.md).

To mint a token, the holder:

1. Sends two requests at the same time:
   - `docker.info()`. It reads `SystemTime`, the time of the clock of the engine, and converts it to microseconds since 1970.
   - A list of the rungs of the key with two label filters, `zukhruf.mutex.namespace=<namespace>` and `zukhruf.mutex.token=<digest>`. It reads the highest number `n`. With no rung, `n` is 0. The namespace filter is necessary: one key in two namespaces has one digest, and step 3 removes each rung that the list gives.
2. Creates the volume of the rung with the higher of the time and `n + 1`, with `docker.volumes.create()`. If it rejects with `NameConflictError`, the holder tries the next number, and so on.
3. Removes the rungs that it listed in step 1. Thus each key keeps one rung. A rung is removed only after a higher rung exists, so a list always finds the highest rung.

The number of the new rung is the token. While the ladder is there, `n + 1` keeps the tokens in order, also when the clock of the engine goes back. When the ladder is gone, the time of a later grant is higher than each earlier token. The tokens can fail to increase only after two faults at the same time: the ladder is gone, and the clock of the engine is behind the highest earlier token.

The engine writes `SystemTime`, so each client of one engine reads one clock, locally and over SSH. `SystemTime` has a precision of nanoseconds, and the offset of the time zone of the engine. A time in microseconds is approximately 2^51, so it fits a signed 64-bit integer and a safe integer of JavaScript. The `Created` time of the claim does not order the grants: the container of a waiter is older than the grant of the holder before it. The `CreatedAt` time of a volume has a precision of seconds only, so the store does not use it.

Each mint is followed by the confirmation of the claim (step 4 of [Acquire](#how-it-works)). Without that confirmation, a stale holder that read the ladder before it lost its claim can climb above the token of the next holder. A probe showed this: the next holder got 1, and the stale holder got 2 (see [Evidence](#evidence)). With the confirmation, the stale holder finds its claim gone and uses no token.

The ladder uses volumes, not containers. `docker container prune` removes each container that does not run, also a container in the state `created`. A ladder of created containers would go back to 1 after each prune. `docker volume prune` keeps named volumes, and only `docker volume prune -a` removes them.

## Acquire modes

`tryAcquire` gives up at once if another caller in this process holds or waits for the key. Otherwise it looks for the name first, and gives up when a claim with a living holder has it, with no container created. If the name is free, it creates its container and renames it once. If another caller took the name meanwhile, it gives up. If the rename succeeds, it mints and confirms as `acquire` does. A failed confirmation gives up. A waiter that gives up removes its container or leaves the in-process queue. See [acquire modes](../concepts/acquire-modes.md).

## Holder check

`isHeld(key)` asks `isHeld()` of `@zukhruf/docker-lease` for the name of the claim: a claim that runs with no holder is not held, as a restart of the daemon with `live-restore` can leave it. It never creates a container and never mints a token, so it never makes a key busy ([ADR 0015](../adr/0015-a-holder-check-never-acquires-the-key.md)).

- No claim: `false`.
- A claim that runs, also paused, and that an exec holds: `true`. No other caller can get the key while its holder lives.
- A claim that runs and that no exec holds: `false`. Its holder is dead or was cut off, and the next caller gets the key.
- A container of another program with the name: `isHeld` rejects with `NameTakenError`, as `acquire` does.
- `created`, `exited`, `dead` or `removing`: `false`. A claim is never `created`, because it gets its name once it runs. The engine removes an ended claim soon. If the removal of the engine fails, a waiter removes it (see [An ended claim](#an-ended-claim)).

The holder can change before the answer arrives. Show the answer, but do not acquire a key because of it.

## Failure modes

- **A holder process stops:** its kernel closes the connection of its exec. The exec ends, the first process of the claim exits, and the engine removes the claim. The next waiter gets the key. Over SSH, the `ssh` process of that connection reads the end of its input and closes the remote side. The claim was removed 75 to 87 ms after a `SIGKILL` on Docker Desktop, and 239 to 260 ms after it over SSH.
- **The connection ends while the holder runs:** the claim exits and the engine removes it, so another caller can get the key. The store aborts the signal of the lease with `LeaseLostError`.
- **The engine restarts:** each connection ends, so each holder gets a lost lease. The claims end too. With `live-restore` a claim can run on; it is not held, and its holder or the next waiter removes it. The volumes of the ladder stay, and the engine time continues, so the tokens continue to increase.
- **A silent partition between the holder and the engine:** nothing reaches the engine, so `cat` continues to run and the key stays held. The [heartbeat](#the-heartbeat) of the holder fails within `heartbeatInterval`, and the signal of the lease aborts. The store tries to remove its claim, but the removal also cannot reach the engine. Waiters then wait until the engine host sees the end of the connection: see the next item.
- **A holder machine stops with no reset:** the engine sees the end of the holder only when the connection ends on the engine host. On a Unix socket, the engine and the holder are on one machine, so this case does not occur. Over SSH, the claim writes a keep-alive byte to its holder each 15 s. Nothing acknowledges it, so the kernel of the engine host ends the connection after its retransmission limit: `tcp_retries2`, 15 by default, about 924.6 seconds on Linux. The key thus stays held for at most about 15.7 minutes, and waiters wait. When the holder machine still runs and only the FIN was lost, the next byte gets a reset, after at most 15 seconds, unless the holder is a Mac in stealth mode: it answers the byte with nothing, and TCP never sends a lost reset again, so the key stays held for about 20.5 minutes, measured through Tailscale SSH ([root ADR 0012](../../../../docs/adr/0012-a-holder-on-a-docker-engine-writes-a-keep-alive-byte-each-15-seconds-so-the-engine-host-ends-the-connection-of-a-holder-that-went-away.md)). A holder outside a test run keeps this path (#6917); the test runner ends its connection with an SSH disconnect before it exits ([testing ADR 0041](../../../testing/docs/adr/0041-the-runs-ssh-connection-lives-in-a-worker-thread-and-the-synchronous-global-teardown-closes-it-before-the-runner-exits.md)). `sshd` on the engine host can end the connection sooner, after `ClientAliveInterval` × `ClientAliveCountMax` seconds: on an engine host that you own, set for example `ClientAliveInterval 10` with `ClientAliveCountMax 3`.
- **A holder stops reading:** for example a process that is stopped. Its kernel still acknowledges each keep-alive byte, so the claim stays. When the output pipe of the claim is full, the claim waits in its write, and `cat` still holds.
- **A waiter behind a silent partition:** its wait does not end. The store sets no time limit on the requests of a waiter. The signal of the caller limits them. Set `ServerAliveInterval` for the engine host in `~/.ssh/config` of the waiter machine, so that `ssh` ends a dead connection within seconds. The caller can give the same option in `sshFlags` when it connects the client that it gives to the store.
- **A caller stops between the create and the start:** its container stays `created`. It has no name of the store, so it keeps the key from nobody, and nothing removes it. Find it by its labels and the status `created`. `docker container prune` removes it.
- **Somebody removes a container before its start:** for example `docker container prune`. The caller creates another one.
- **The engine does not remove an ended claim:** the claim stays `exited` or `dead`. A waiter removes it. See [An ended claim](#an-ended-claim).
- **A container that is no lease has the name of the claim:** `acquire` and `tryAcquire` reject with `NameTakenError`. See [A name that is no claim](#a-name-that-is-no-claim).
- **A holder freezes:** waiters wait while its connection lasts. If the connection ends meanwhile, another holder can get the key. The frozen holder sees the lost lease only when it runs again. A [fenced resource](../concepts/fencing-tokens.md) refuses its late writes.
- **Somebody removes a claim:** for example `docker rm -f` or `docker container prune`. Another caller can get the key at once. The connection of the holder ends, and the holder gets a lost lease.
- **Somebody removes the ladder:** for example `docker volume prune -a`, `docker system prune -a --volumes`, a wipe of the engine, or a cleanup by the labels of the caller. The next token is the engine time, which is higher than each earlier token. A fenced resource thus accepts the writes of the next holder and refuses the writes of a stale holder. This is not true if the clock of the engine is also behind the highest earlier token at that time. See [The token](#the-token).
- **The clock of the engine goes back:** the ladder keeps the tokens in order, because each token is at least the highest rung + 1.
- **The image is not on the engine:** the create rejects with `ImageNotFoundError`, and the call rejects. The store never pulls an image. Pull it before the app starts.
- **The image has no `sh`:** the start fails, and the call rejects.
- **The image has `sh`, and no `cat`, `head`, `timeout` or `mkfifo`:** the container exits before its first byte, and the call rejects with an error that names the image. The store does not try again: a new container would end the same way.
- **Other software uses the same names:** two stores with the same `namespace` on one engine share their locks. That is the purpose of `namespace`. Do not give other containers or volumes names that start with it.
- **The Docker client is disposed:** each connection ends, so each holder gets a lost lease.

See [failure modes](../concepts/failure-modes.md).

## Options

| Option              | Default | Description                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker`            | —       | A `Docker` client of `@zukhruf/docker`. It selects the engine. The caller owns it and disposes of it; a disposal ends each connection, and each held key is lost.                                                                                                                                                                                                                                                                                     |
| `image`             | —       | The image of each claim. It must be on the engine, and it must have `sh`, `cat`, `head`, `timeout` and `mkfifo` on its `PATH`. The store never pulls it. A small image, for example `alpine:3` (8.4 MB), is enough.                                                                                                                                                                                                                                   |
| `namespace`         | —       | The first part of each name and the value of the label `zukhruf.mutex.namespace`. Stores with the same namespace on one engine share their locks. It must match `[a-zA-Z0-9][a-zA-Z0-9_.-]*`.                                                                                                                                                                                                                                                         |
| `heartbeatInterval` | —       | Milliseconds between two heartbeats of a holder, and the time limit of each heartbeat. Make it larger than a slow inspect of the engine.                                                                                                                                                                                                                                                                                                              |
| `clock`             | —       | The clock of the heartbeat. Give `globalThis` in production; a test gives a fake clock, for example `createClock()` of `@sinonjs/fake-timers` ([`@zukhruf/async`](../../../async/README.md#run-a-wait-on-a-clock)).                                                                                                                                                                                                                                   |
| `labels`            | `{}`    | Labels that the store puts on each claim and each rung, so that a cleanup or an operator can find them. The labels `zukhruf.mutex.namespace`, `zukhruf.mutex.key` and `zukhruf.mutex.token` of the store replace labels with the same names. A test run gives `(await new DockerTestbed({ environment: process.env }).defaults()).Labels` of `@zukhruf/testing`, so that the run's reaper removes what a killed test process left after the run ends. |

The first four options are required. `labels` is optional.

## Changes this design forces in other packages

1. **`@zukhruf/docker`: `start()` of a container whose removal is in progress rejects with `ContainerNotFoundError`.** The engine answers such a start with 409 `container is marked for removal and cannot be started`. Before this change, `start()` rejected with a plain `DockerEngineError`. Now `start()` inspects the container after a 409. If the container is gone or in the state `removing`, `start()` rejects with `ContainerNotFoundError`. A start after the removal ends gets 404 and `ContainerNotFoundError`, as before. The test `start() that races a removal without force runs the container or is a ContainerNotFoundError with its ID` in `packages/docker/src/containers.test.ts` shows it. For the store, the two answers mean one thing: the container is gone, so create it again. Since 2026-12-22, `@zukhruf/docker-lease` does this. In the probe, a start that raced a removal got the 409 in 19 of 20 runs and the 404 in 1. Without the change, the store must read the status and the text of a `DockerEngineError`. With it, the store catches one class. The package already makes a class for each answer that changes the next step of a caller.

2. **`@zukhruf/docker-lease` holds the claim.** Until 2026-12-22, the store had its own code for the create, the attach, the start, the keep-alive byte and the wait of a waiter (#8564). [ADR 0001 of docker-lease](../../../docker-lease/docs/adr/0001-a-lease-that-ends-with-its-process-is-a-package-on-top-of-the-docker-client.md) says why this is a package and no part of `@zukhruf/docker`. The queue, the heartbeat and the token stay in the store.

These changes are not necessary:

- **The `cat` on a stdin pipe in `@zukhruf/testing` (`src/docker/host.ts`).** It ends an `ssh` port forward when the test process stops. The claim ends a container when the connection of its holder ends. The two have the same idea, but they use different mechanisms (an `ssh` process and an exec on the engine) and change for different reasons. They do not share code, so nothing moves to `@zukhruf/docker`.
- **The run and the run cleanup of `@zukhruf/testing`.** The store does not know them. A test or a child process gets the labels of its run from `defaults()` of a `DockerTestbed`, the seam that `@zukhruf/testing` has for other container APIs. That call also holds the run's reaper, which removes resources by these labels after the run's last test process ends, also a create that the engine finished after its process stopped.

## Evidence

`src/lock-stores/docker/docker-engine-store.test.ts` has one test for each design error that the probes found. The name of each test says what the wrong design broke. Each test uses a new `namespace` on the local engine. Its disposal removes each container and volume with the label of that namespace. Each store also gets the labels of the test run, so the teardown of the run removes what a killed test process left. A test that must stop a caller at one step uses a Unix socket proxy in front of the socket of the engine. The proxy keeps the requests of that caller from the engine.

| Test                                                                                                                                    | Wrong design that makes it fail                                                |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| A killed holder's key goes to the next waiter                                                                                           | A claim without `StdinOnce`; a claim without `AutoRemove`                      |
| A waiter wakes when the holder releases between the rename of the waiter and its wait                                                   | A wait with `docker.events()` that subscribes after the failed rename          |
| A caller that stopped between the create and the start keeps the key from nobody                                                        | A container that gets the name of the claim at its create                      |
| A caller whose container was removed before the start waits for the next holder and gets a higher token                                 | A failed start that rejects the acquire                                        |
| A holder that lost its claim during the mint gets no token                                                                              | A mint with no confirmation of the claim                                       |
| A held key is lost within heartbeatInterval when the engine stops answering                                                             | No heartbeat, only the attach. The proxy stops forwarding and closes no socket |
| The tokens increase after docker container prune                                                                                        | A ladder of created containers                                                 |
| The tokens increase after the ladder volumes are removed                                                                                | A token from the ladder alone                                                  |
| A rung above the engine time still gives a higher token                                                                                 | A token from the engine time alone                                             |
| The tokens increase when the container of a waiter is older than the grant of the holder before it and the ladder is removed in between | A token from the `Created` time of the claim                                   |
| A token has the microseconds of the engine time, also when the engine writes the offset of its time zone                                | A time from `Date.parse`, which keeps milliseconds only; a time read as UTC    |
| A claim name that a container which is no lease has rejects with NameTakenError, and that container stays                               | A waiter that removes or waits for any container with the name                 |
| A process whose only work is a held key keeps running until it loses the key                                                            | A heartbeat whose timer does not keep the process running                      |
| A waiter gets the key when the released claim stays dead after a failed removal                                                         | A wait for the removal of an `exited` claim                                    |
| A claim that runs with no holder, as a restart of the engine can leave it, is not held, and the next caller gets the key                | A claim judged by the state of its container                                   |
| A holder whose list missed a stale minter's new rung still gets a token above the previous holder's                                     | A mint that asks for the highest rung, not the highest rung + 1                |

Each wrong design of the store before 2026-12-22 was put back into a copy of the store, one at a time, and each one made its test fail. On 2026-12-22, five mutations of the present store each made its test fail: a token from `Created`, a time read as UTC, a heartbeat with an unref'd timer, a mint with no confirmation, and another name for the claim.

The same file also has the tests of the lock store contract: two stores on one engine never run tasks of one key at the same time, a waiter gets the key when the holder releases it, `tryAcquire` gives up on a held key, `isHeld` creates nothing, the tokens of one key increase, a cancelled acquire rejects with the reason of its signal, two namespaces do not share a key or its tokens, each claim and rung carries the labels of the caller, and the labels of the store replace labels of the caller with the same names. One test runs a plain `node --test` on a test file that kills its own process while it holds a key. That test process is a run of its own. After the run ends, its reaper removes each claim and rung of that process.

`DockerEngineStore` is a row of the group test files of the lock-store contract in [`src/lock-stores/`](../../src/lock-stores/): the tests in one process, across processes, across threads, and the loss of a lease when the engine stops answering. Each test gets a new `namespace` on the local engine. A child process or a worker thread connects its own client to the same engine. A child exits when its test process ends, even with `SIGKILL`. A child that opens the store is a run of its own and holds the reaper of its run, so its rungs go when it ends. `src/testing/matrix-child-process.test.ts` tests both.

These facts come from the design of 2026-10, when the store created the claim with its name. They come from probes with `@zukhruf/docker` (from `packages/docker/dist`) on Node.js 26.10.0, before the design. Each probe used two engines: Docker Desktop 29.8.0 on macOS (API 1.56, a Unix socket, image `node:lts-alpine`), and Docker 28.5.0 on Ubuntu 24.04.4 over SSH (API 1.51, image `alpine:3`). The SSH engine had `ClientAliveInterval 0`, `TCPKeepAlive yes`, and the Linux TCP keep-alive defaults 7200, 75 and 9. The `~/.ssh/config` of the client had `ControlMaster auto` and `ControlPersist 60`.

- **One create gets the name.** 20 rounds of 6 creates with one name at the same time. In each round on each engine, one create succeeded and 5 rejected with `NameConflictError`. A round took 46 ms (median) on Docker Desktop and 175 ms over SSH.
- **The claim ends when the holder stops.** A holder process created, attached and started a claim, and was then killed with `SIGKILL`. `cat` exited 63 to 74 ms later on Docker Desktop and 221 to 245 ms later over SSH. The engine removed the claim 75 to 87 ms and 239 to 260 ms after the kill (3 runs each). No `ssh` process of the holder ran after it.
- **Without `StdinOnce`, the claim runs forever.** After the kill, the claim still ran 18.4 seconds later, on both engines.
- **Without `AutoRemove`, the name stays taken.** `cat` exited 65 ms after the kill, but the claim was still there, `exited`, 18.4 seconds later.
- **A create, an attach and a start.** On Docker Desktop: 20 to 86, 5 to 8, and 44 to 57 ms. Over SSH: 108 to 185, 400 to 542, and 447 to 491 ms. Over SSH with no connection sharing: up to 153, 1491 and 1324 ms.
- **A stopped `ssh` with connection sharing stops nothing.** The 3 `ssh` processes of a holder were stopped with `SIGSTOP`. The attach continued, because each `ssh` process gives its input to the shared master connection. When the holder was killed, the claim was gone within 3 seconds. Thus this probe cannot show a silent partition.
- **A stopped `ssh` with no connection sharing keeps the claim, and the heartbeat finds it.** With `ControlMaster=no`, the 3 `ssh` processes of a holder were stopped with `SIGSTOP`. A heartbeat with an interval of 2000 ms timed out 2.9 seconds later. The claim still ran after 5, 15 and 30 seconds, and also after the holder was killed. After `SIGCONT`, the engine removed the claim 251 ms later. A real partition, with no answers from the kernel, was not tested: it needs a firewall rule on the client machine.
- **A release wakes the next waiter.** A holder removed its claim, and a waiter in `wait({ condition: 'removed' })` created, attached and started the next claim. This took 139 to 233 ms on Docker Desktop (10 runs) and 1072 to 2697 ms over SSH (5 runs).
- **An event stream loses a release.** A waiter got `NameConflictError`, the holder removed its claim, and then the waiter subscribed to `destroy` events with the name filter. No event arrived within 4 seconds, on both engines. A subscription with `since` set to the `Created` time of the claim and the ID filter got the `destroy` event, but the engine keeps only a limited buffer of past events.
- **A wait by ID has no gap.** `wait({ condition: 'removed' })` on a claim that was already removed rejected at once with `ContainerNotFoundError` (404). A wait that raced a forced removal resolved in 60 of 60 runs on Docker Desktop and in 20 of 20 runs over SSH.
- **An abandoned claim stays.** A process created and attached a claim and was killed before the start. 10 seconds later, the claim was still `created`, and a wait for its removal timed out after 5 seconds, on both engines.
- **A start and a removal without `force` never both succeed.** On Docker Desktop, with the removal 0 to 120 ms after the start, the start succeeded and the removal rejected with `ContainerRunningError` in 60 of 60 runs; the claim ran. Over SSH, with 0 to 900 ms, the removal succeeded and the start rejected with `ContainerNotFoundError` in 20 of 20 runs; the claim was gone. On Docker Desktop with no delay, the removal succeeded in 20 of 20 runs, and the start rejected with `DockerEngineError` 409 `container is marked for removal and cannot be started` in 19 runs and with `ContainerNotFoundError` in 1.
- **One create gets a volume name.** 15 rounds of 6 `volumes.create()` with one name at the same time. In each round on each engine, one create succeeded and 5 rejected with `NameConflictError`.
- **The ladder.** 10 mints one after the other gave 1 to 10, and one rung stayed. A mint (list, create, remove) took 3 to 9 ms on Docker Desktop and 220 to 452 ms over SSH. 3 mints at the same time gave 11, 12 and 13.
- **A mint with no confirmation gives a stale holder a higher token.** Holder A read the ladder, and then its claim was removed. Holder B got the claim and minted 1. Then A minted 2. A find of A's claim by its ID gave `undefined`.
- **Prune** (Docker Desktop, with a label filter). `docker volume prune` kept a named volume. `docker container prune` removed a `created` container. `docker volume prune -a` removed the named volume.
