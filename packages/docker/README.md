# @zukhruf/docker

> **Status: implemented.** Each call of the `## API` block works. The tests of this package use fake engines. The tests of [`packages/docker-tests`](../docker-tests/) run containers, `exec()`, files, logs and an image build on a real engine; none of them calls `networks`, `volumes` or a `prune()`. A Windows named pipe is not proved yet (backlog #2753). The decisions are in the [ADRs](./docs/adr/). The package leads, and the repositories that use Docker change to fit it ([ADR 0003](./docs/adr/0003-the-package-leads-and-the-repositories-change.md)).

A client for the Docker Engine API on Node.js. It selects the engine that the Docker CLI selects, and it sends HTTP requests to that engine with `node:http`: through a Unix socket, a Windows named pipe, or SSH, which `@zukhruf/ssh` speaks inside the Node process ([ADR 0015](./docs/adr/0015-an-ssh-engine-is-reached-through-zukhruf-ssh-in-the-node-process.md)). It needs no Docker CLI on the `PATH` of this machine; an SSH engine needs the `ssh` binary, for `ssh -G`, and a Docker CLI on the engine host. It depends on `@zukhruf/async`, `@zukhruf/ssh` (and through it on ssh2), and on [`modern-tar`](https://www.npmjs.com/package/modern-tar), which writes and reads the tar archives of the file requests and of a build context. Thus a desktop app that starts from the macOS Dock can use it, and so can a test, a sandbox or a deploy tool.

The package covers the containers of one engine and the resources around them: their images, volumes, networks, files, processes, output and events.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Connect to the engine

`Docker.connect()` selects the engine in the order of the Docker CLI ([ADR 0002](./docs/adr/0002-the-engine-is-the-one-that-the-docker-cli-selects.md)):

1. `DOCKER_HOST`.
2. `DOCKER_CONTEXT`.
3. `currentContext` in `config.json` of `DOCKER_CONFIG`, or of `~/.docker`.
4. The `default` context. Its host is `DOCKER_HOST`, or `unix:///var/run/docker.sock`, or `npipe:////./pipe/docker_engine` on Windows.

The package does not read `process.env`. The host program gives its environment as `environment`, and the package reads `DOCKER_HOST`, `DOCKER_CONTEXT` and `DOCKER_CONFIG` from it. Without `environment`, no variable applies, and the selection reads only the context store.

Then `connect()` sends `GET /_ping` and negotiates the API version. Dispose the client to close its connections. After the disposal starts, a request in flight and each new request reject with a `ClientDisposedError`. An idle connection does not keep the process running.

```ts
import { Docker } from '@zukhruf/docker';

await using docker = await Docker.connect({
  clock: globalThis,
  environment: process.env,
  signal: AbortSignal.timeout(5_000),
});
console.log(docker.context, docker.host, docker.apiVersion);
// desktop-linux unix:///Users/me/.docker/run/docker.sock 1.51
```

`clock` is the clock of the waits of the client, for example the wait while another removal of a container ends. Give `globalThis` in production. A test gives a fake clock, for example `createClock()` of `@sinonjs/fake-timers` ([`@zukhruf/async`](../async/README.md#run-a-wait-on-a-clock)).

A client keeps its engine. To use another engine, connect again with a context name or a host. A `context` ignores `DOCKER_CONTEXT` and `currentContext`. The `default` context still takes its host from `DOCKER_HOST`, as in the Docker CLI. A `host` ignores the environment:

```ts
await using remote = await Docker.connect({
  clock: globalThis,
  context: 'limerence-dokploy',
  environment: process.env,
});
await using local = await Docker.connect({
  clock: globalThis,
  host: 'unix:///var/run/docker.sock',
});
```

The package accepts `unix://`, `npipe://` and `ssh://` hosts. It refuses `tcp://` ([ADR 0003](./docs/adr/0003-the-package-leads-and-the-repositories-change.md) gives the reason).

A `unix://` socket has a queue of the connections that the engine did not accept yet. When it is full, macOS refuses a connect (`ECONNREFUSED`) and Linux gives `EAGAIN`. The client then connects again after short waits on its `clock`, for at most 250 ms, and then fails with a `ConnectionFailedError`. Thus a burst of connects, such as many tests that start at once, waits for the engine to accept. The cost: a socket file with no listener, such as the one of a stopped Docker Desktop, also refuses, so it fails about 250 ms later. A socket that does not exist and a denied socket fail at once. No request goes twice: the wait comes before the request has a connection ([ADR 0018](./docs/adr/0018-a-connect-to-a-unix-socket-whose-queue-is-full-connects-again-for-at-most-a-quarter-second.md)). The one exception is a GET or HEAD whose kept connection the engine closed before any answer: it goes once more on a new connection ([ADR 0020](./docs/adr/0020-a-get-or-head-whose-kept-connection-closes-before-the-answer-goes-once-more-on-a-new-connection.md)).

## List the contexts

`Docker.contexts()` reads the context store and gives each context with its host. The `default` context is in the list too. `current` marks the context that `Docker.connect()` selects with the same `environment` and no `context` or `host`.

```ts
const local = (await Docker.contexts({ environment: process.env })).filter(
  ({ host }) => !host.startsWith('ssh://'),
);
// [{ name: 'default', host: 'unix:///var/run/docker.sock', current: false },
//  { name: 'desktop-linux', host: 'unix:///Users/me/.docker/run/docker.sock', current: true }]
```

A product with its own rule selects from this list. For example, a scan for databases on this machine connects to each local context and skips SSH engines: a container's published port on an SSH engine is on another machine.

## Catch the errors that change what you do next

An error has its own class when a caller does something different after it: start the engine, pull the image, start the container, pick another name ([ADR 0007](./docs/adr/0007-an-error-has-its-own-class-when-the-caller-handles-it-differently.md)). Each class comes from the request and its HTTP status. When one status has two meanings, the package sends one more request to tell them apart.

| Class                      | When                                                                                                                                                                                                                                                                                                                                          | What the caller does next                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `ConnectionFailedError`    | The connection does not open (no socket, a refusal, an `EACCES` denial, an SSH login, host key or channel that fails), or it dies before the answer                                                                                                                                                                                           | Treat the engine as absent, or ask to start Docker |
| `UnsupportedEngineError`   | The engine's highest API version is lower than the lowest one that the package supports, or than the one that a call needs                                                                                                                                                                                                                    | Ask to update Docker                               |
| `UnsupportedHostError`     | The host is not `unix://`, `npipe://` or `ssh://`, for example `tcp://`                                                                                                                                                                                                                                                                       | Skip that context, or give another host            |
| `ContextNotFoundError`     | `Docker.connect({ context })` names a context that the context store does not have                                                                                                                                                                                                                                                            | Pick another context from `Docker.contexts()`      |
| `ContainerNotFoundError`   | A request about a container gets 404, or a start, an attach or the logs are refused and an inspect finds the container gone, removing or dead                                                                                                                                                                                                 | Create the container again                         |
| `ContainerNotRunningError` | An exec or a kill gets 409, an exec start gets 404 because the engine dropped the exec with its stopped container, an exec start is refused inside its output (exit code 128, no process) while the container does not run, or an attach finds the container exited or paused. `state` comes from an inspect: `created`, `exited`, `paused` … | Start or unpause it, then try again                |
| `ContainerRunningError`    | A removal without `force` gets 409, and an inspect shows that the container runs                                                                                                                                                                                                                                                              | Stop it first, or remove it with `force`           |
| `NameConflictError`        | A create of a container, network or volume, or a rename of a container, finds the name taken                                                                                                                                                                                                                                                  | Use `createOrGet()`, or another name               |
| `ImageNotFoundError`       | A create, a pull or a tag gets 404, or a push reports an error in its progress and an inspect does not find the image                                                                                                                                                                                                                         | Pull or build the image; check the name or `auth`  |
| `NetworkNotFoundError`     | A start or a connect gets 404 (500 on an engine in swarm mode), and a lookup finds the network missing; a request about a network gets 404                                                                                                                                                                                                    | Create the network first                           |
| `VolumeNotFoundError`      | A request about a volume gets 404                                                                                                                                                                                                                                                                                                             | Create the volume again                            |
| `BindSourceNotFoundError`  | A create or a start refuses a bind mount whose `source` does not exist on the engine's host                                                                                                                                                                                                                                                   | Tell the user which host path is missing           |
| `VolumeInUseError`         | A volume removal gets 409                                                                                                                                                                                                                                                                                                                     | Remove its containers first, or wait and try again |
| `NetworkInUseError`        | A network removal gets 403 while running containers are connected                                                                                                                                                                                                                                                                             | Disconnect them first                              |
| `ImageInUseError`          | An image removal gets 409                                                                                                                                                                                                                                                                                                                     | Remove its containers first, or use `force`        |
| `BuildFailedError`         | `images.build()` reports an error in its progress: a step of the Dockerfile fails, or a base image is missing. `vertex` and `output` name the step                                                                                                                                                                                            | Show the step and its output; pull the base first  |
| `PathNotFoundError`        | A file request gets 404 and the container exists                                                                                                                                                                                                                                                                                              | Use a default, or create the file                  |
| `NotAFileError`            | `readFile()` finds a directory, a link or another kind of entry. `kind` names it                                                                                                                                                                                                                                                              | Use `getArchive()` for the tree                    |
| `ReadOnlyPathError`        | The engine refuses an extraction, and an inspect shows that the directory is on a read-only root filesystem or in a read-only mount                                                                                                                                                                                                           | Write under a writable mount, or use `exec()`      |
| `ClientDisposedError`      | The client was disposed, so it closed the connection of a request in flight, of a request after the disposal started, or of an open stream                                                                                                                                                                                                    | Ignore it in a shutdown that disposed the client   |
| `IncompleteOutputError`    | A stdin write of an exec or an attach fails before the output ends, and no output came on a Unix socket or a named pipe, or the caller did not take it                                                                                                                                                                                        | Go on, or run it again if that is safe             |

Each class extends a base class, so a broad catch still works. `DockerError` is the base of every error of the package. An answer without the fields that the package reads, such as one from a server that is no Docker engine, rejects with a `DockerError` that names what the engine should have sent. `DockerEngineError` is the base of every answer of the engine that is an error. It has `status` and `request` (the `method` and `path` of the request), and its `message` is the message of the engine. The base keeps the request apart in `request`, so `path` on `PathNotFoundError`, `NotAFileError` and `ReadOnlyPathError` is the path in the container. An error with no class of its own, such as an error in the progress of a pull, is a `DockerEngineError`.

`ConnectionFailedError` has two messages, and its `cause` is the error of Node, of `@zukhruf/ssh` (`AuthenticationError`, `KeyError`, `RevokedError`, `OpenChannelError`) or of `ssh -G`. `Cannot connect to the engine at <host>.` means that the connection did not open, also after the wait for a full queue of a Unix socket ([Connect to the engine](#connect-to-the-engine)). `Error during the connection to the engine at <host>.` means that the connection opened and then failed before the answer. A `GET` or `HEAD` that the client sent on a kept connection, which the engine closed before the answer, first goes once more on a new connection, as Go's `net/http` sends it again; the error comes when that one fails too. Another method never goes again, as the engine may have acted on it ([ADR 0020](./docs/adr/0020-a-get-or-head-whose-kept-connection-closes-before-the-answer-goes-once-more-on-a-new-connection.md)). Over SSH, a sentence after the message can name the step that failed ([SSH engines](#ssh-engines)).

A connection that is lost after the answer started is not a `ConnectionFailedError`, and it is not a `DockerError`. The call or the iteration rejects with the error of Node: the message `aborted` and the code `ECONNRESET` for a JSON answer and for a stream such as events, followed logs or the progress of a pull, and the error of the socket for an attach or an exec. The stream does not start again by itself: call the method again. The Go client of Moby has the same rule ([ADR 0011](./docs/adr/0011-only-a-failure-before-the-answer-is-a-connection-failure.md)).

For an exec or an attach on a Unix socket or a named pipe, a reset of the connection (`ECONNRESET`) is the end of the output, as in the Podman runtime. The iteration first gives the output that came before the reset. The exit code comes from the engine, as at each end of the output. Thus, when the connection drops in the middle of a run and the engine stays up, the call gives the real exit code with only the output that came before the drop. The call then waits until the command ends, as the Podman runtime waits for the exit. Give a signal to limit that wait. Another error of the socket rejects the iteration after the output that came before it ([ADR 0012](./docs/adr/0012-a-reset-ends-the-output-and-a-failed-write-is-an-error-only-when-output-can-be-lost.md)).

```ts
import {
  ConnectionFailedError,
  ContainerNotRunningError,
  Docker,
  ImageNotFoundError,
} from '@zukhruf/docker';

try {
  await using docker = await Docker.connect({
    clock: globalThis,
    context: 'desktop-linux',
    environment: process.env,
  });
  return await docker.containers.list();
} catch (error) {
  if (error instanceof ConnectionFailedError) return [];
  throw error;
}

const create = () => docker.containers.create({ Image: 'postgres:18' });
await using postgres = await create().catch(async (error) => {
  if (!(error instanceof ImageNotFoundError)) throw error;
  await docker.images.pull('postgres:18');
  return create();
});

await postgres.exec({ Cmd: ['pg_isready'] }).catch(async (error) => {
  if (!(error instanceof ContainerNotRunningError)) throw error;
  if (error.state === 'paused') await postgres.unpause();
  else await postgres.start();
  return postgres.exec({ Cmd: ['pg_isready'] });
});
```

Some answers of the engine are not errors here:

| Call                                                                                                 | Engine answer | Result      |
| ---------------------------------------------------------------------------------------------------- | ------------- | ----------- |
| `containers.find()`, `containers.inspect()`, `volumes.find()`, `networks.find()`, `images.inspect()` | 404           | `undefined` |
| `container.stat()` of a missing path or a missing container                                          | 404           | `undefined` |
| `container.start()` of a running container, `container.stop()` of a stopped one                      | 304           | resolves    |
| `remove()` of a missing container, volume, network or image                                          | 404           | resolves    |

A removal of a container whose removal is already in progress (409) inspects the container until it is gone, and then resolves. When the other removal fails and the container stays, it sends a forced removal again. The signal stops the wait.

## Create a container that you own

The first argument of a request is the body that the [Engine API reference](https://docs.docker.com/reference/api/engine/) documents, with its field names. The second argument holds what the client adds: the query, such as `name`, and a `signal`. The package exports the type of each body and each answer with the name of the reference, such as `HostConfig`, or of Moby where the reference gives none, such as `ContainerCreateRequest` (`container.CreateRequest`). The volume that the engine gives is `VolumeInspect`, because `Volume` is the handle.

`containers.create()` gives an `OwnedContainer`. Disposal of an owned container removes it with its anonymous volumes ([ADR 0004](./docs/adr/0004-a-handle-owns-its-container-only-when-it-created-it.md)).

```ts
await using postgres = await docker.containers.create(
  {
    Image: 'postgres:18',
    Env: ['POSTGRES_PASSWORD=postgres'],
    Labels: { 'com.example.owner': 'tests' },
    ExposedPorts: { '5432/tcp': {} },
    HostConfig: {
      PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] },
      Memory: 1024 ** 3,
    },
  },
  { name: 'example-postgres' },
);
await postgres.start();
const published = await postgres.port(5432);
// { host: '127.0.0.1', port: 55012 }
```

`HostConfig` has the fields of the Engine API reference at API 1.44, with their names and types. A field comes into the type when a caller needs it ([ADR 0008](./docs/adr/0008-hostconfig-grows-field-by-field-from-the-engine-api-reference.md)). The fields that `docker run` flags set are these, for example:

| `docker run` flag | `HostConfig` field                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `--memory-swap`   | `MemorySwap`: memory and swap together, in bytes; `-1` for no limit on swap. Set `Memory`.                 |
| `--cpuset-cpus`   | `CpusetCpus`, such as `'0-1'`                                                                              |
| `--ulimit`        | `Ulimits`, such as `[{ Name: 'nofile', Soft: 1024, Hard: 2048 }]`                                          |
| `--sysctl`        | `Sysctls`, such as `{ 'net.ipv4.ip_forward': '1' }`                                                        |
| `--runtime`       | `Runtime`, such as `'runc'`                                                                                |
| `--dns`           | `Dns`, such as `['9.9.9.9']`                                                                               |
| `--device`        | `Devices`, such as `[{ PathOnHost: '/dev/fuse', PathInContainer: '/dev/fuse', CgroupPermissions: 'rwm' }]` |
| `--gpus all`      | `DeviceRequests: [{ Count: -1, Capabilities: [['gpu']] }]`                                                 |

The engine keeps a `DeviceRequests` entry at the create. On a host with no GPU, the start fails with `DockerEngineError` and 500.

`container.port()` reads the binding of the container's port from an inspect. It gives `undefined` when the port is not published. An address that binds each interface (`0.0.0.0`, `::` or empty) gives the loopback address of the same family. On an SSH engine, the port is on the remote machine. `@zukhruf/testing` binds it to that machine's address, so a test connects there directly (its ADR 0049).

## Find a container

`containers.find()` sends one inspect. It gives a `Container` with the ID of the engine, or `undefined`. A `Container` names its container by that ID, never by a name: when another container takes the name later, the handle still acts on the first one. A `Container` has no disposal, so `await using` on it is a type error. A found container belongs to whoever created it.

`containers.inspect()` sends the same request. It gives the inspect answer of the engine, or `undefined` when the engine has no such container. Use it to read a container: its state, its configuration or its network settings. Use `containers.find()` to act on a container: a `Container` can start it, stop it, remove it or run a command in it.

```ts
const info = await docker.containers.inspect('shared-db');
console.log(info?.State?.Status, info?.Config?.Env);

const db = await docker.containers.find('shared-db');
if (db && !(await db.inspect()).State?.Running) await db.start();

const owned = await docker.containers.list({
  all: true,
  filters: { label: ['com.example.owner=tests'] },
});
```

## Create a container, or get the one that has the name

`containers.createOrGet()` creates the container. When another container has the name, it gives that container. It handles the 409 of the engine and the short time in which the name is taken but an inspect does not find it yet.

The container that exists wins: the package does not compare its configuration. A product that needs the same configuration compares it itself, for example with a label that holds a fingerprint.

```ts
const result = await docker.containers.createOrGet(
  { Image: 'postgres:18', Env: ['POSTGRES_PASSWORD=postgres'] },
  { name: 'shared-db' },
);
if (result.created) console.log('created', result.container.id);
await result.container.start();
// result.created === true:  result.container is an OwnedContainer
// result.created === false: result.container is a Container
```

## Run a container to its end

`containers.run()` creates the container, attaches to its output, starts it, waits for its end, and removes it. It gives the exit code and the output. A non-zero exit code is data, not an error. A cancel through the signal also removes the container.

```ts
const { exitCode, stdout } = await docker.containers.run(
  {
    Image: 'alpine:3',
    Cmd: ['sh', '-c', 'uname -m'],
    WorkingDir: '/work',
    HostConfig: { Binds: [`${process.cwd()}:/work:ro`] },
  },
  { signal: AbortSignal.timeout(60_000) },
);
```

For output while the container runs, attach before the start. A container process is one stream of chunks, in the order of the engine. Each chunk names its stream ([ADR 0005](./docs/adr/0005-output-is-one-stream-of-chunks-and-only-a-close-ends-the-input.md)):

```ts
await using tests = await docker.containers.create({
  Image: 'node:lts-alpine',
  Cmd: ['npm', 'test'],
  WorkingDir: '/app',
  HostConfig: { Binds: [`${process.cwd()}:/app`] },
});
const output = await tests.attach();
await tests.start();
for await (const { stream, data } of output) {
  (stream === 'stdout' ? process.stdout : process.stderr).write(data);
}
if ((await output.exitCode) !== 0) throw new Error('The tests failed');
```

`attach()` reads the state of the container first. For a created container, the exit code is the code of its next exit, so attach before `start()`. For a running container, it is the code when the container stops. An exited or a paused container makes `attach()` reject with `ContainerNotRunningError`.

An attach keeps the process running until it ends, as each request in flight does. With `ref: false`, the attach does not keep the process running, as an idle connection does not. The call itself keeps the process running until it resolves, so `await container.attach({ ref: false })` always gives its attach. The attach works as before while other work keeps the process running. When the process exits, its hijacked connection closes. A lease uses this: a container that runs `cat` on the standard input of the attach ends when its holder process exits, for any reason. Testcontainers holds its Ryuk session the same way, on an unreferenced socket.

```ts
const lease = await docker.containers.create({
  Image: 'busybox:1.37',
  Entrypoint: ['cat'],
  Cmd: [],
  OpenStdin: true,
  StdinOnce: true,
  HostConfig: { AutoRemove: true },
});
await lease.attach({ stdin: true, ref: false });
await lease.start();
```

## Let the process exit during a call

Each call that sends a request keeps the process running until its answer ends. An engine that stopped answering can then hold a process that has nothing else to do. With `ref: false`, the call does not keep the process running, on any of its requests and waits:

```ts
void container.remove({ force: true, ref: false }).catch(() => undefined);
```

Use it for a call that nobody waits for. When nothing else keeps the process running, Node exits before the answer comes, also during an `await` of the call, as it does for `ref: false` of `node:timers/promises`. `attach()` and `spawn()` give something that outlives the call, so there `ref` is for the attach and the command, not for the call. A new connection to an `ssh://` engine keeps the process running until its SSH channel is open ([ADR 0021](./docs/adr/0021-ref-false-holds-for-a-whole-call-and-an-attach-or-a-spawn-keeps-the-process-until-it-resolves.md)).

## Run a command in a container

`container.exec()` runs a command next to the main process of a running container. It gives the exit code, standard output, standard error, and `output`, the two in the order of the engine. The package does not remove the last newline.

```ts
const result = await postgres.exec({
  Cmd: ['psql', '-U', 'postgres', '-tAc', 'select 1'],
  Env: ['PGCONNECT_TIMEOUT=5'],
});
// { exitCode: 0, stdout: '1\n', stderr: '', output: '1\n' }
```

`stdin` sends input to the command, and the package then ends the input:

```ts
await postgres.exec(
  { Cmd: ['psql', '-U', 'postgres'] },
  { stdin: 'create table notes (body text);' },
);
```

The container can stop between the create and the start of the exec. The engine then answers the start with 409, or with 404 once it dropped the exec. Moby can also take the start, upgrade the connection and then refuse the exec inside its output, with a line such as `FailedPrecondition: container <id> init process is not running`. The exec then ends with exit code 128 and no process. The package inspects the exec for its exit code anyway, so for exit code 128 and no process it inspects the container too: a container that does not run makes the exit code reject with `ContainerNotRunningError`, a removed one with `ContainerNotFoundError`. Moby gives exit code 128 for each error of the runtime that it does not know, so in a running container the exit code stays 128. `exec()` and `collect()` reject, and the line is not in a result. An iteration of `spawn()` gets the line as output: the package learns of the refusal only after the output ends, and the same bytes can be output of a command.

A command can end before it reads all of its input, such as `head -c1`. The engine then closes the connection, and the write of the input fails. That failure is not an error of the call: the input that the command did not read is not an error, and the result of the command stands.

But after a failed write, Node closes the connection, and output that is still on the way is lost. Thus the call rejects with `IncompleteOutputError` when the write fails before the output ends, in two cases:

- No output came, on a Unix socket or a named pipe. The package cannot know if the command printed output: `true` prints nothing and loses nothing.
- The caller did not take the output, and the package stopped the reads. `exec()` takes each chunk at once, so it never gets this case. `collect()` does the same from the moment of its call, so it gets this case only when output came before the call.

The error has the exit code of the command, and its `cause` is the error of the write. The output can be incomplete, not certainly incomplete. The caller goes on, or runs the command again when that is safe. The package does not run the command again: the command did run, and some commands are not safe to run two times ([ADR 0012](./docs/adr/0012-a-reset-ends-the-output-and-a-failed-write-is-an-error-only-when-output-can-be-lost.md)).

Over an SSH connection that the process opened itself, a command that leaves its input unread differs from a Unix socket in three cases. ADR 0012 gives the sizes and the reasons:

- The command printed nothing, and the engine closed before the input arrived. Over SSH, the call gives the result. The Unix socket rejects with `IncompleteOutputError`.
- The caller waits for its write before it reads, and the output is larger than about 135 KB. Over SSH, the write waits, and the caller then gets the whole output. The Unix socket rejects, up to a limit of 170 to 250 KB.
- The caller reads late, and the output is smaller than about 130 KB. Over SSH, the caller can get every byte and then `IncompleteOutputError`. The Unix socket ends cleanly. This occurs from about 100 KB when the caller does not wait for its write and does other work for each chunk. It occurs from 64 KB when the command exited and the caller then writes two times before it reads or calls `collect()`.

`container.spawn()` gives the container process while the command runs. With `stdin: true`, the container process has a writable `stdin`. Only `stdin.close()` ends the input. The package drops an empty write, so an empty write never ends the input.

```ts
const psql = await postgres.spawn(
  { Cmd: ['psql', '-U', 'postgres', '-tA'] },
  { stdin: true },
);
const input = psql.stdin!.getWriter();
await input.write(new TextEncoder().encode('select now();\n'));
await input.close();
const { stdout } = await psql.collect();
```

A command keeps the process running until it ends, as each request in flight does. With `ref: false`, as for `attach()`, it does not, and the inspects of its exit code do not either. When the process exits, its hijacked connection closes, and the engine ends the input of the command. A holder uses this: one `cat` for each holder process, run in a container whose main process waits until no `cat` is left. Ryuk of Testcontainers counts its connections in the same way.

```ts
await reaper.spawn({ Cmd: ['cat'] }, { stdin: true, ref: false });
```

`spawn()` gives an exec process: a container process with the `id` of the exec and `inspect()`, which reads the state of the exec (`GET /exec/{id}/json`). `Pid` is 0 until the engine starts the process, also when the answer of the start already came and `Running` is true. `ExitCode` is `null` until the process ends. The engine drops an exec with its container, so for a removed container `inspect()` and `exitCode` reject with `ContainerNotFoundError`. `attach()` gives a container process with no `id`: an attached container has no exec.

```ts
const shell = await container.spawn({ Cmd: ['sh', '-c', 'sleep 300'] });
const { Running, Pid, ExitCode } = await shell.inspect();
```

The end of the input depends on the host. On a Unix socket, the package shuts down the write side of the socket. Over SSH, it ends the channel with `SSH_MSG_CHANNEL_EOF`, and the SSH server shuts down the write side of the engine socket. On a Windows named pipe, it writes a message of zero bytes, because a pipe has no shutdown of one side: the engine listens on its pipe in message mode and reads that message as the end. `CloseWrite` of go-winio, which the Docker CLI uses, sends the same message.

A signal cancels the wait. It does not stop the command: the Engine API has no request that stops an exec. To stop a command, kill the container, or run the command under `timeout` in the container. A signal also cancels an iteration of a container process: the iteration rejects with the reason of the signal, as each cancel does ([the async glossary](../async/CONTEXT.md)).

A container or an exec with a TTY (`Tty: true`) gives a raw stream. Then each chunk is `stdout`. The TTY setting decides, as in the Docker CLI, and not the Content-Type of the answer, which some engines leave out ([ADR 0014](./docs/adr/0014-output-framing-follows-the-tty-setting-as-the-docker-cli-chooses-it.md)).

## Read the logs

`container.logs()` gives the logs until now: standard output, standard error and `output`, as `exec()` does. `container.readLogs()` gives the same logs chunk by chunk, for output that does not fit in memory. The iteration ends when the engine has sent what it has, also while the container runs. `container.followLogs()` gives chunks as the container writes them. The iteration ends when the container stops. When the signal aborts first, each iteration rejects with the reason of the signal. All three take the query of the Engine API: `tail`, `since` and `timestamps`.

```ts
const { output } = await postgres.logs({ tail: 50 });

for await (const { data } of postgres.followLogs({
  signal: AbortSignal.timeout(30_000),
})) {
  if (new TextDecoder().decode(data).includes('ready to accept connections'))
    break;
}
```

## Read and write files

The package moves files through the archive requests of the engine, not through exec ([ADR 0006](./docs/adr/0006-files-move-through-the-archive-requests-not-through-exec.md)). Thus the requests work on a stopped container, and on an image with no shell.

```ts
await postgres.writeFiles([
  {
    path: '/docker-entrypoint-initdb.d/schema.sql',
    data: 'create table notes (body text);',
  },
  {
    path: '/srv/run.sh',
    data: '#!/bin/sh\npg_isready\n',
    mode: 0o755,
    uid: 999,
    gid: 999,
  },
  { path: '/srv/cache', directory: true },
]);

const config = await postgres.readFile(
  '/var/lib/postgresql/data/postgresql.conf',
);
const stat = await postgres.stat('/srv/run.sh');
// { name: 'run.sh', size: 120, mode: 493, mtime: '…', linkTarget: '' }
```

- `writeFiles()` sends one archive. It extracts the archive in the deepest directory that holds each entry and that already exists, which it finds with `stat()`. The engine creates each parent directory that an entry implies below that directory. Thus a container with a read-only root filesystem can still get files in a writable volume: the engine checks only the directory of the extraction.
- A written entry belongs to its `uid` and `gid`, or to root (0:0) when it has none. The package puts them in the archive, and the engine keeps the owner of each entry in the archive.
- A parent directory that an entry implies is not in the archive. The engine creates it with mode 0755 and the owner of the root of the container, not with the `uid` and `gid` of the entry, and `copyUIDGID` does not change that (`createImpliedDirectories` and `ImpliedDirectoryMode` in [moby/go-archive](https://github.com/moby/go-archive/blob/6a97244bc508500258d8e984a043d61b138c53da/archive.go#L28-L38)). For another owner or mode, list the directory as an entry: `{ path, directory: true, uid, gid }`. The source of the engine gives the same advice. With `copyUIDGID`, `writeFiles()` lists these directories itself (next item).
- `writeFiles(files, { copyUIDGID: true })` gives each entry to the user of the container (`Config.User`), as the engine resolves that user for an exec. Its files are `ContainerUserFile`s, which have no `uid` or `gid`. It also lists each directory that the write creates, so that the user owns those too. A directory that exists stays out of the archive and keeps its owner, because `copyUIDGID` gives an existing directory entry to the user as well. To find the directories it creates, it stats each directory that holds an entry below the deepest one that exists.
- `putArchive(directory, archive, { copyUIDGID: true })` gives each extracted entry to the user of the container (`Config.User`) in place of the owner in the archive.
- `writeFiles()` does not replace a directory with a file, or a file with a directory. It rejects with `DockerEngineError`, the directory or file stays, and `message` is the message of the engine. A directory entry onto a symlink to a directory also rejects. The engine extracts entries in order and stops at the conflict, so the entries before it stay written.
- `putArchive(directory, archive, { noOverwriteDirNonDir: true })` applies the same refusal to an archive. Without this option, the engine replaces the existing entry: a file over a directory deletes the directory tree.
- `readFile()` gives the bytes of one regular file. A missing path makes it reject with `PathNotFoundError`, and a directory, a link or another kind of entry with `NotAFileError`. Two limits come from `modern-tar`, which reads the archive. A file whose name is only white space is not read: `readFile()` rejects with a `DockerError` that says "has no entry". In a process that replaced the global `ReadableStream` with a subclass, `readFile()` of each file rejects with a `DockerError` that says "is not a valid tar archive".
- `stat()` gives `undefined` for a missing path and for a missing container, in one request. The engine answers both with 404, and an answer to `HEAD` has no body that tells them apart; no leading client sends a second request ([ADR 0013](./docs/adr/0013-a-stat-of-a-missing-path-or-container-is-undefined-in-one-request.md)). A missing container makes `readFile()`, `getArchive()`, `writeFiles()` and `putArchive()` reject with `ContainerNotFoundError`.
- `getArchive(path)` and `putArchive(directory, archive)` give the tar streams themselves, for a directory or a large tree.
- The engine cannot reach `/proc`, `/sys`, `/dev`, a tmpfs mount, or a mount made inside the container. For such a path, use `exec()`.
- When the directory of the extraction is on a read-only root filesystem or in a read-only mount, `writeFiles()` and `putArchive()` reject with `ReadOnlyPathError`.

## Control a container

```ts
await postgres.stop({ t: 10 }); // SIGTERM, then the engine sends SIGKILL after 10 seconds
await postgres.restart({ t: 10 });
await postgres.kill('SIGINT');
await postgres.pause();
await postgres.unpause();
await postgres.rename('postgres-old');
const { StatusCode } = await postgres.wait({ condition: 'not-running' });
await postgres.remove({ force: true, v: true });
```

`stop()` and `restart()` keep the meaning of the engine: after `t` seconds, the engine kills the main process.

The engine gives a name to one container at a time. `rename()` to a name that another container has rejects with `NameConflictError`, and the container keeps its own name.

## Commit a container to an image

`container.commit()` makes an image of the filesystem and the configuration of a created, running or stopped container, as `docker commit` does, and gives its `ImageID` (`{ ID }`). Prepare a container once, commit it, and start each new container from the image.

```ts
await using template = await docker.containers.create({
  Image: 'alpine:3',
  Cmd: ['sleep', 'infinity'],
});
await template.start();
await template.exec({ Cmd: ['apk', 'add', 'git'] });
await template.stop({ t: 0 });
const { ID } = await template.commit({
  reference: 'example/sandbox:1',
  comment: 'alpine with git',
  changes: ['ENV TEMPLATE=1'],
});
await docker.containers.run({
  Image: 'example/sandbox:1',
  Cmd: ['git', '--version'],
});
```

- `reference` is `repository:tag`, as `images.tag()` takes it. With no tag, the engine tags the image `latest`; with no `reference`, the image has no name.
- `changes` are Dockerfile instructions that the engine applies to the configuration of the image, such as `ENV`, `CMD` or `WORKDIR`.
- The engine pauses a running container during the commit, unless `pause` is `false`.
- A missing container makes `commit()` reject with `ContainerNotFoundError`. The image has no owner, as each image: remove it with `images.remove()`.

## Volumes

`volumes.create()` gives an `OwnedVolume`. Disposal of an owned volume removes it. A volume has no ID, so its name names it.

```ts
await using data = await docker.volumes.create({
  Labels: { 'com.example.owner': 'tests' },
});
await docker.containers.run({
  Image: 'alpine:3',
  Cmd: ['touch', '/data/ready'],
  HostConfig: {
    Mounts: [{ Type: 'volume', Source: data.name, Target: '/data' }],
  },
});
```

The engine gives the volume a name when the body has none. The Engine API answers a create with a taken name with the existing volume, not with an error. Thus the package adds a creation label with a random value, and it compares the label of the answer: `volumes.create()` rejects with `NameConflictError` for a taken name, and `volumes.createOrGet()` gives `{ created: false, volume }`. `volumes.find()` and `volumes.list()` work as they do for containers.

## Networks

`networks.create()` gives an `OwnedNetwork`. Disposal removes the network. `networks.find()`, `networks.createOrGet()` and `networks.list()` work as they do for containers.

```ts
await using network = await docker.networks.create({ Name: 'example-net' });
await network.connect(postgres, { Aliases: ['db'] });
await network.disconnect(postgres);
```

- From API 1.44, the engine refuses a create with a taken name. Thus `networks.create()` rejects with `NameConflictError`, and `networks.createOrGet()` gives `{ created: false, network }` with the network that exists.
- Only a running container has an endpoint on a network. Thus only a running container keeps a network from its removal, and `NetworkInUseError` gives the IDs of the running containers.
- The engine keeps the network of a created container for its start. Thus a connect of a created container to a missing network resolves, and `start()` then rejects with `NetworkNotFoundError`.
- `remove()` of `bridge`, `host` or `none` rejects with `DockerEngineError` and 403: the engine never removes a pre-defined network.
- `networks.prune()` deletes the networks that the `filters` of the Engine API select (`label` and `until`), except each one that a running container uses, and gives their names in `NetworksDeleted`, empty when it deleted none. On an engine that other programs use, give a `label` filter, because a prune without one can delete their networks. A prune while a prune of containers or networks runs rejects with `DockerEngineError` and status 409.

## Images

Images have no owner: an image is a cache that each container on the engine shares, so no handle removes one on disposal.

```ts
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable, Writable } from 'node:stream';

if (!(await docker.images.inspect('alpine:3')))
  await docker.images.pull('alpine:3', { platform: 'linux/amd64' });

const ghcr = {
  username: 'me',
  password: process.env.GHCR_TOKEN!,
  serveraddress: 'ghcr.io',
};
await docker.images.pull('ghcr.io/example/private:1', { auth: ghcr });
await docker.images.tag('app:1', 'ghcr.io/example/app:1');
await docker.images.push('ghcr.io/example/app:1', { auth: ghcr });

const amd64 = { os: 'linux', architecture: 'amd64' };
const image = await docker.images.inspect('alpine:3', { platform: amd64 });
const archive = await docker.images.save(['alpine:3'], { platform: amd64 });
await archive.pipeTo(Writable.toWeb(createWriteStream('alpine.tar')));
await docker.images.load(Readable.toWeb(createReadStream('alpine.tar')));
await docker.images.remove('alpine:3');

const { ImagesDeleted, SpaceReclaimed } = await docker.images.prune({
  filters: { dangling: ['false'], label: ['example.app=1'] },
});
```

`pull()`, `push()` and `load()` read the progress of the engine until the end. They reject with `DockerEngineError` when the engine reports an error in the progress. Then `status` is `undefined`, because the HTTP status was 200. The engine answers a push of an image that it does not have with 200 too, and reports the error in the progress. Thus `push()` inspects the image after an error in the progress: when the engine does not have the image, `push()` rejects with `ImageNotFoundError`.

`pull()` and `containers.create()` take a platform as text, `'linux/amd64'`, because their requests take that form. `inspect()`, `save()` and `load()` take an `OCIPlatform` object, because their requests take a platform as JSON. The package encodes it. Each needs an API version:

| Call               | One platform | More than one platform |
| ------------------ | ------------ | ---------------------- |
| `images.inspect()` | 1.49         | -                      |
| `images.save()`    | 1.48         | 1.52                   |
| `images.load()`    | 1.48         | 1.52                   |

An engine below that version ignores one platform: a save then writes each platform of the image, and an inspect gives the platform of the host. It refuses more than one platform with 400. Thus, when the API version of the client is lower, the call rejects with `UnsupportedEngineError` before the request ([ADR 0009](./docs/adr/0009-a-platform-below-its-api-version-fails-and-is-not-ignored.md)).

A save with a platform writes only the content of that platform. A load with a platform loads only that platform: when the archive does not have it, the containerd image store rejects with `DockerEngineError`, and the classic image store loads nothing and resolves. An inspect with a platform gives that platform of the image. On the containerd image store, it does so for each platform of the index of the image, also when the content of that platform is not on the engine (`multiPlatformSummary` in [`image_list.go` at docker-v29.4.2](https://github.com/moby/moby/blob/docker-v29.4.2/daemon/containerd/image_list.go#L366-L372)). Thus an inspect with a platform does not tell whether to pull: pull the platform.

`images.prune()` deletes the images that no container uses. The engine selects them, and the `filters` of the Engine API narrow its selection: `dangling`, `until` and `label`. With no `dangling` filter, the engine deletes only images that have no name. `dangling: ['false']` also deletes unused images that have a name. On an engine that other programs use, give a `label` filter, because a prune without one can delete their images. A filter does not protect their pulls: on the containerd image store, each prune ends each pull in progress on the engine, and that pull rejects with `lease does not exist` (the engine does this, not this package: `daemon/containerd/image_prune.go` of [Moby at 402d0a16f131](https://github.com/moby/moby/blob/402d0a16f131/daemon/containerd/image_prune.go)). Do not prune while another program pulls. `ImagesDeleted` lists each deleted image and each removed name, and it is empty when the engine deleted nothing. A second prune while one runs rejects with `DockerEngineError` and status 409.

`images.remove()` of one name of an image that has more names removes only that name. A removal of an image that a container uses, or a removal by ID of an image with more than one name, rejects with `ImageInUseError`. `auth` holds explicit credentials. The package runs no credential helper, because a helper is a program on the `PATH`.

## Build an image

`images.build(context, options)` builds an image with BuildKit through `POST /build`, reads the progress to its end, and gives the `ImageID` of the image (`{ ID }`). The options have the names of the query of the Engine API: `dockerfile` (a path in the context, `Dockerfile` by default), `t` (one name or more), `buildargs`, `labels`, `platform` (`'linux/amd64'`, as `pull()` takes it), `target` and `nocache` ([ADR 0016](./docs/adr/0016-an-image-build-sends-a-tar-context-to-buildkit-through-the-engine-api-and-the-caller-pulls-each-base-image-first.md)).

```ts
import { BuildFailedError, Docker } from '@zukhruf/docker';

await using docker = await Docker.connect({
  clock: globalThis,
  context: 'desktop-linux',
  environment: process.env,
});

// The build has no BuildKit session: pull each base image first.
await docker.images.pull('alpine:3.20.3', { platform: 'linux/amd64' });

const dockerfile = `FROM alpine:3.20.3
ARG GREETING
RUN echo "$GREETING" > /greeting.txt
`;
const { ID } = await docker.images.build(
  { files: [{ path: 'Dockerfile', data: dockerfile }] },
  {
    t: 'example/greeting:1',
    buildargs: { GREETING: 'hello' },
    labels: { 'example.app': 'greeting' },
    platform: 'linux/amd64',
  },
);
console.log(ID);

try {
  await docker.images.build(
    {
      files: [
        {
          path: 'Dockerfile',
          data: 'FROM alpine:3.20.3\nRUN echo no-network; exit 3\n',
        },
      ],
    },
    { platform: 'linux/amd64' },
  );
} catch (error) {
  if (!(error instanceof BuildFailedError)) throw error;
  console.log(error.vertex);
  console.log(error.output);
  console.log(error.message);
}
await docker.images.remove('example/greeting:1');
```

The output on Docker Desktop (Engine 29.9.3):

```text
sha256:14e33ef70e470a06b1c6eabd22ed35a93130722d5877de2dafceb9a89f364de1
[2/2] RUN echo no-network; exit 3
no-network

process "/bin/sh -c echo no-network; exit 3" did not complete successfully: exit code: 3
```

The context has three forms:

| Context         | What the engine gets                                                                                                                                                                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ files }`     | A tar of the files in memory, owner 0:0, gzipped. A file has `path`, `data` and an optional `mode` (0o644 by default); a directory has `path`, `directory: true` and an optional `mode` (0o755 by default).                                                                                       |
| `{ directory }` | A tar of a folder on this machine, gzipped and streamed one file at a time. Its `.dockerignore` filters it as the Docker CLI does, `!` exceptions too. The Dockerfile and `.dockerignore` are always sent. Each entry keeps its mode and mtime, gets owner 0:0, and a symbolic link stays a link. |
| `{ archive }`   | The tar of the caller, a `ReadableStream` or a `Uint8Array`, as it is.                                                                                                                                                                                                                            |

**Pull each base image first.** The build has no BuildKit session, so BuildKit cannot ask the client for registry credentials. Before Engine 29.6.0, such as the 29.4.2 (BuildKit v0.29.0) of the GitHub runner `ubuntu-26.04` that `ubuntu-latest` gives ([runner image readme](https://github.com/actions/runner-images/blob/3556d77480d4ddcea99344ba63343bc623f81e59/images/ubuntu/Ubuntu2604-Readme.md)), a base that is not on the engine fails with `no active sessions`, also from a public registry. On each version, a base from a registry with credentials fails so. A base that is on the engine builds: when the resolve from the registry fails, BuildKit uses the local image. From 29.6.0 on, BuildKit asks the registry first. Thus `pull()` each `FROM` image with its `platform` and `auth`, then build. The call never sends `pull`, because then BuildKit does not use the local image, and it takes no `auth`. Secrets, `RUN --mount=type=ssh` and credentials inside the build need the session (backlog #5455): use the CLI for them ([Send the Docker CLI to the same engine](#send-the-docker-cli-to-the-same-engine)).

**The first entry of an `archive`.** BuildKit reads the first 1024 bytes of the body. When they hold neither the magic of a compressed archive nor a whole tar header, BuildKit takes the whole body as the Dockerfile, and the build fails with `unknown instruction: PaxHeader/…`. Thus an `archive` is compressed (gzip, bzip2, xz or zstd), or its first entry needs no PAX or GNU header: a name of 100 bytes or less (or a ustar split of 155 and 100 bytes), a link target of 100 bytes or less, a user and group name of 32 bytes or less, a uid and gid of 2097151 or less, a size of less than 8 GiB, and no extended attributes. A tar from macOS `tar` with extended attributes fails so. The package gzips the `files` and `directory` bodies that it makes, so their first entry can be any entry.

An error in the progress rejects with `BuildFailedError`, a `DockerEngineError` whose `status` is `undefined`, because the HTTP status was 200. `vertex` is the name of the step that failed, such as `[2/2] RUN make`, and `output` is the last 64 KiB of that step's output. A missing base image is a `BuildFailedError` too. Its message differs by engine, so no code reads it. An answer before the progress, such as 400 for a bad parameter, is a `DockerEngineError` with its status. The signal ends the request, and the engine then cancels the build. Over SSH, the context streams through the channel of the request, and the build runs on the engine host.

## Wait for an event of the engine

`docker.watch()` opens a stream of the events of the engine, and resolves when the engine answers. Without `since`, the stream starts at the time of the engine clock before the request, so each event after `watch()` resolved comes, also when the engine clock and the clock of this process differ ([ADR 0017](./docs/adr/0017-watch-opens-a-node-stream-of-events-at-the-engine-clock-before-its-request-so-it-loses-no-event-after-it-resolves.md)). The stream is a `Readable` of Node in object mode, and each chunk is one `EventMessage`. Wait with the operators of Node, such as `find()`, `filter()`, `take()` and `toArray()`.

Open the stream first. Then act, or check the state once. Then wait on the stream, and destroy it in `finally`:

```ts
const events = await docker.watch({
  filters: { container: [postgres.id], event: ['health_status'] },
  signal: AbortSignal.timeout(60_000),
});
try {
  if ((await postgres.inspect()).State?.Health?.Status !== 'healthy') {
    await events.find(
      (event: EventMessage) => event.Action === 'health_status: healthy',
    );
  }
} finally {
  events.destroy();
}
```

The check sees a fact that came before the open, and the stream gives each fact after it. `find()` gives `undefined` when the engine ends the stream first: open the stream again, and check the state again.

Give the signal to `watch()`. It destroys the stream with the reason of the signal, also while no event comes. The `signal` of an operator, as in `find(fn, { signal })`, does not end a stream that gives no event (Node 26.13.1). When the connection is lost, the stream is destroyed with the error of Node.

Destroy the stream when the wait ends. A destroy closes its connection at once. After its match, `find()` stops reading, but it destroys the stream only when the next event comes, and that event is lost to a second `find()`. A disposal with `await using` rejects with the error of a stream that the signal or a lost connection destroyed, so a wait that failed throws a `SuppressedError` (Node 26.13.1); `destroy()` in `finally` keeps the error of the wait. To wait for events in order, take them together, or iterate with `iterator({ destroyOnReturn: false })`:

```ts
const events = await docker.watch({
  filters: { container: [reaper.id], event: ['start', 'die'] },
});
try {
  await reaper.restart();
  const [started, died] = await events.take(2).toArray();
} finally {
  events.destroy();
}
```

With `since`, the stream starts at that instant of the engine clock, such as the `Created` of a container, and `watch()` reads no clock. The engine keeps only its last 256 events, so an older event does not come.

`docker.events()` gives the events as an async iterable. It sends its request at the first `next()`, and without `since` it gives only the events after the engine adds the subscription, which comes after the headers. An event right after the call can be lost. Use `watch()` to wait for an event.

## Send the Docker CLI to the same engine

Image builds and Compose stay with the Docker CLI. `docker.cliEnvironment` gives the variables that send the CLI to the engine of the client, whatever context is current:

```ts
import spawn from 'nano-spawn';

await spawn(
  'docker',
  ['buildx', 'build', '--platform', 'linux/amd64', '-t', 'app', '.'],
  { env: docker.cliEnvironment },
);
// docker.cliEnvironment is { DOCKER_HOST: docker.host, DOCKER_CONTEXT: undefined }
```

## SSH engines

For an `ssh://` host, the client speaks SSH inside the Node process with `@zukhruf/ssh` ([ADR 0015](./docs/adr/0015-an-ssh-engine-is-reached-through-zukhruf-ssh-in-the-node-process.md)):

1. `ssh -G <sshFlags> -o ConnectTimeout=30 -- <host>` resolves the host with `~/.ssh/config`, as the `ssh` command would: jump hosts, `ProxyCommand`, identity files, the agent, known hosts and `StrictHostKeyChecking`.
2. The client opens one SSH connection to it, or joins the connection that the processes of the user share by `ControlMaster` and `ControlPath` ([Share one SSH connection between processes](#share-one-ssh-connection-between-processes)).
3. A path in the host names the engine socket ([Name the engine socket in the host](#name-the-engine-socket-in-the-host)). Without one, a session runs `docker context inspect --format '{{.Endpoints.docker.Host}}'` on the engine host: the engine is the one that its Docker CLI selects. It must be a `unix://` engine.
4. Each connection of the HTTP client is a channel of the SSH connection to that socket (`direct-streamlocal@openssh.com`), not a process.

An attach, an exec, followed logs and events each use their own channel. The client keeps idle channels for the next request. Disposal closes the SSH connection, or ends this process's use of a shared one. While no request is in flight and no stream is held, the connection does not keep the process alive. When the process dies, also by `SIGKILL`, the kernel closes its connection, and the SSH server closes every channel and the engine sockets they opened: nothing is left on either machine.

An `ssh://` engine needs the `environment` option, such as `process.env`: `ssh -G` runs with it, and the client reads `SSH_AUTH_SOCK` and `HOME` from it. Without it, `Docker.connect` rejects at once with a `ConnectionFailedError` that says so.

A server can refuse the channel to the engine socket. Tailscale SSH allows a socket only under the home, `/tmp` and `/run/user/<uid>`, so it refuses a rootful `/run/docker.sock`. `Docker.connect` then rejects with a `ConnectionFailedError` that names the socket, the refusal of the server and the fixes: rootless Docker, whose socket is under `/run/user/<uid>`, or an OpenSSH server. A third fix lives on the engine host: a symlink in the user's home to the socket, with `DOCKER_HOST` naming the link in that user's shells, so the socket path that `docker context inspect` reports is one Tailscale SSH allows (a NixOS host does this with a tmpfiles rule and `environment.extraInit`). The client does not fall back to `docker system dial-stdio`.

With npm's `strict-allow-scripts`, add `"ssh2": false` and `"cpu-features": false` to `allowScripts`.

A bundler, such as esbuild or electron-vite, must keep `cpu-features` external. ssh2 requires it inside a `try`/`catch`, and its `.node` binding cannot go into a bundle. When it is external and not installed, ssh2 runs without it, as in the text2sql desktop app (`apps/desktop/electron/electron.vite.config.ts`).

### Give flags to ssh

`sshFlags` are raw flags of `ssh`. Only an engine at an `ssh://` host uses them, also when a context or `DOCKER_HOST` selected that host. An engine at a `unix://` or `npipe://` host ignores them.

```ts
await using remote = await Docker.connect({
  clock: globalThis,
  host: 'ssh://root@box',
  environment: process.env,
  sshFlags: ['-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2'],
});
```

The flags go to `ssh -G` before the config file, and `-o ConnectTimeout=30` after them. OpenSSH uses the first value that it gets for each option, so a flag of the caller wins over `~/.ssh/config`, and both win over the 30 s of the Docker CLI. A flag that changes the config works (`-o`, `-i`, `-J`, `-F`, `-p`, `-l`); a flag that only changes the run of `ssh`, such as `-v`, does nothing.

### Share one SSH connection between processes

Each `Docker.connect` to an `ssh://` engine opens an SSH connection, and a handshake costs 0.2–2 s. With `ControlMaster` and `ControlPath`, the processes of the user share one connection to the host, as OpenSSH shares one for the Docker CLI. The first process becomes the master, and each later one joins it (`@zukhruf/ssh` [ADR 0013](../ssh/docs/adr/0013-processes-share-a-connection-by-controlmaster-and-controlpath-as-openssh-shares-one.md)). Sharing saves the handshake and the connections to the host. It does not save the session that each `Docker.connect` runs on the host for the engine socket (`docker context inspect`, [ADR 0002](./docs/adr/0002-the-engine-is-the-one-that-the-docker-cli-selects.md)). Turn it on in `~/.ssh/config`, as Docker's docs advise for the Docker CLI, or in `sshFlags`:

```ts
await using docker = await Docker.connect({
  clock: globalThis,
  environment: process.env,
  sshFlags: ['-o', 'ControlMaster=auto', '-o', 'ControlPath=~/.ssh/cm-%C'],
});
```

The disposal then ends this process's use of the connection. A process that is the master does not exit while another process uses its connection, so do not run such clients under `node --test --test-force-exit`: it kills the master's process when its file ends, and the streams of the other files fail.

### Name the engine socket in the host

Without a path, each `Docker.connect` asks the Docker CLI on the SSH server for its engine socket: a session runs `docker context inspect` there ([ADR 0002](./docs/adr/0002-the-engine-is-the-one-that-the-docker-cli-selects.md)). A path in the `ssh://` host names the socket, and no command runs on the server, as in the connection helper of the Docker CLI (`docker --host=unix://<path> system dial-stdio`):

```ts
await using docker = await Docker.connect({
  clock: globalThis,
  environment: process.env,
  host: 'ssh://deploy@build-box/var/run/docker.sock',
});
```

A context or `DOCKER_HOST` can hold the same host. The path must be the socket of the engine on the server: when that socket moves, the host must change with it. On `DOCKER_CONTEXT=mac-mini` (Docker Desktop, with a shared connection), `docker:test` took 40–44 s with the lookup and 28 s with the socket named in the host (measured 2026-11-19).

### End a dead connection

`ConnectTimeout` is a limit for the start of the connection only: the connect, the SSH handshake and the key exchange. No call has a time limit after that.

Without a keepalive, a connection to a machine that stops answering hangs the call, as it hangs the Docker CLI. The call ends only when its signal aborts.

With a keepalive (`ServerAliveInterval` and `ServerAliveCountMax`, in `~/.ssh/config` or in `sshFlags`), the client ends the connection when the machine stops answering, on the `clock` of the client. A call that waits for its answer rejects with `ConnectionFailedError`: `Error during the connection to the engine at <host>.` An open stream, such as followed logs or events, rejects with the error of Node (`aborted`, `ECONNRESET`), which is not a `DockerError`.

```
Host box
  ServerAliveInterval 10
  ServerAliveCountMax 2
```

With `ControlMaster` and `ControlPath`, the clients share one SSH connection ([Share one SSH connection between processes](#share-one-ssh-connection-between-processes), df254574). The tests of a run share one, through `@zukhruf/testing`.

## Parse a host

A program that opens its own SSH connection to an engine host needs the host in two parts. `ssh` takes the destination, and OpenSSH refuses a path in an `ssh://` destination. The engine socket is the path. `parseHost(host)` splits the host as the client and the connection helper of the Docker CLI split it (`src/host.ts`, 71eed15b). `@zukhruf/testing` uses it to give `ssh -G` the destination of an `ssh://` host (`src/docker/host.ts`).

The result is a `ParsedHost`. Its `kind` is `'unix'`, `'npipe'` or `'ssh'`. An `ssh://` host gives an `SshHost`, whose `socketPath` is `undefined` when the host has no path: then the Docker CLI on the server selects the engine socket. A host that is not `unix://`, `npipe://` or `ssh://`, such as `tcp://`, throws `UnsupportedHostError` (`src/errors.ts`):

```ts
import { UnsupportedHostError, parseHost } from '@zukhruf/docker';

parseHost('ssh://deploy@build-box/var/run/docker.sock');
// { kind: 'ssh', host: 'ssh://deploy@build-box/var/run/docker.sock',
//   destination: 'ssh://deploy@build-box', socketPath: '/var/run/docker.sock' }
parseHost('ssh://deploy@build-box');
// { kind: 'ssh', host: 'ssh://deploy@build-box',
//   destination: 'ssh://deploy@build-box', socketPath: undefined }
parseHost('unix:///var/run/docker.sock');
// { kind: 'unix', host: 'unix:///var/run/docker.sock', socketPath: '/var/run/docker.sock' }
try {
  parseHost('tcp://build-box:2375');
} catch (error) {
  if (!(error instanceof UnsupportedHostError)) throw error;
  console.log(error.message);
  // The host "tcp://build-box:2375" is not supported: use a unix://, npipe:// or ssh:// host.
}
```

## The API version

The path of each request starts with the API version, as in `/v1.51/containers/json`. `Docker.connect()` reads the highest version of the engine from `GET /_ping`. The client then uses the lower of that version and its own highest version. It refuses an engine that is older than its own lowest version with `UnsupportedEngineError`. `docker.apiVersion` gives the version that the client uses.

Some options need a higher version than the lowest one, such as the `platform` of `images.save()`. When the version of the client is lower, the call rejects with `UnsupportedEngineError` before the request, and `minimumVersion` is the version that the call needs. See [Images](#images).

The lowest version is 1.44. From that version on, "`POST /networks/create` with a duplicated name now fails systematically" ([Engine API version history](https://docs.docker.com/reference/api/engine/version-history/)), and `networks.createOrGet()` needs that refusal. The highest version is the highest one that the tests of the package run on.

## What the package does not do

[ADR 0003](./docs/adr/0003-the-package-leads-and-the-repositories-change.md) gives the reason for each:

- Compose, and image builds that need a BuildKit session: secrets, SSH mounts and registry credentials inside the build. Use the CLI with `docker.cliEnvironment`.
- Engines on TCP.
- Credential helpers. Give `auth` instead.
- A stop or a time limit for one exec.
- The output of an exec after a detach.
- Swarm: services, tasks, nodes, secrets and configs.

## The same concepts in other systems

| Concept                       | Other systems                                                                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A client of the Engine API    | [moby/moby/client](https://github.com/moby/moby/tree/master/client) (Go), [bollard](https://github.com/fussybeaver/bollard) (Rust), [dockerode](https://github.com/apocas/dockerode) (Node.js) |
| The selection of the engine   | `resolveContextName` of [docker/cli](https://github.com/docker/cli/blob/master/cli/command/cli.go); the master branch of bollard                                                               |
| Fixed socket paths            | The client strategies of Testcontainers, and docker-modem. They do not read contexts.                                                                                                          |
| The SSH channel to the engine | [connhelper of docker/cli](https://github.com/docker/cli/blob/master/cli/connhelper/connhelper.go) (an `ssh` process); Podman's bindings (a channel of its own SSH client)                     |
| An owned handle               | `ownsLifecycle` of microsandbox, which stops a sandbox on disposal only when the handle owns it                                                                                                |
| A handle by its ID            | The stable `id` of a microsandbox handle, which refuses to act on a replacement that reused the name                                                                                           |
| Create, or get by name        | `connectOrCreate` of microsandbox: the existing sandbox wins                                                                                                                                   |
| One stream of chunks          | `ExecEvent` of microsandbox; "Stream format" in the Engine API reference; `stdcopy.StdCopy` of Moby                                                                                            |
| Files through archives        | `docker cp`; `copyFilesToContainer` of Testcontainers; `fs()` of microsandbox                                                                                                                  |
| Errors by HTTP status         | `errdefs` of Moby: `NotFound` for 404, `Conflict` for 409, `NotModified` for 304                                                                                                               |
| API version negotiation       | The Go client of Moby, which negotiates by default                                                                                                                                             |

## API

```ts
/** Parses a unix://, npipe:// or ssh:// host. Each other host is an UnsupportedHostError. An ssh:// host splits as the Docker CLI splits it: the destination for ssh, and the engine socket that a path of the host names. */
export function parseHost(host: string): ParsedHost;
export type ParsedHost =
  { kind: 'unix' | 'npipe'; host: string; socketPath: string } | SshHost;
export interface SshHost {
  kind: 'ssh';
  host: string;
  destination: string;
  socketPath: string | undefined;
}

export class Docker implements AsyncDisposable {
  /** Selects the engine in the order of the Docker CLI, pings it and negotiates the API version. */
  static connect(options: ConnectOptions): Promise<Docker>;
  /** Each context of the context store, and the default context. */
  static contexts(options?: {
    environment?: Environment;
  }): Promise<DockerContext[]>;

  /** The context that selected the engine: 'default' for DOCKER_HOST or a host option. */
  readonly context: string;
  readonly host: string;
  readonly apiVersion: string;
  /** Sends the Docker CLI to this engine: { DOCKER_HOST, DOCKER_CONTEXT: undefined }. */
  readonly cliEnvironment: Readonly<Record<string, string | undefined>>;
  readonly containers: Containers;
  readonly volumes: Volumes;
  readonly networks: Networks;
  readonly images: Images;

  info(options?: RequestOptions): Promise<SystemInfo>;
  /** The events of the engine as they happen. An abort of the signal rejects the iteration with its reason. A lost connection rejects it with the error of Node. */
  events(
    options?: RequestOptions & { since?: number; filters?: Filters },
  ): AsyncIterable<EventMessage>;
  /** Opens a stream of the events of the engine, and resolves when the engine answers: a Readable in object mode, one EventMessage for each chunk. Without `since`, the stream starts at the time of the engine clock before the request (`SystemTime` of GET /info). The signal destroys the stream with its reason. Destroy the stream when the wait ends. */
  watch(
    options?: RequestOptions & {
      /** An instant of the engine clock, in seconds since the Unix epoch. */
      since?: number;
      filters?: Filters;
    },
  ): Promise<Readable>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** The environment of the host program, such as process.env. The package reads DOCKER_HOST, DOCKER_CONTEXT and DOCKER_CONFIG; for an ssh:// engine, `ssh -G` runs with it, and @zukhruf/ssh reads SSH_AUTH_SOCK and HOME from it. An ssh:// engine needs it. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** A context or a host, never both. */
export type ConnectOptions = CancelOptions & {
  environment?: Environment;
  /** The clock of the waits of the client, and of the time of the files that it writes: a `WallClock` of `@zukhruf/async`. Production gives `globalThis`. */
  clock: WallClock;
  /** Raw flags of `ssh`, given to `ssh -G` before the config file. Only an engine at an `ssh://` host uses them. */
  sshFlags?: readonly string[];
} & ({ context?: string; host?: never } | { host?: string; context?: never });

export interface DockerContext {
  name: string;
  host: string;
  /** The context that connect() selects with the same environment and no context or host. */
  current: boolean;
}

export interface CancelOptions {
  /** Cancels the wait for the engine. */
  signal?: AbortSignal;
}

/** The options of a call that sends requests to the engine. */
export interface RequestOptions extends CancelOptions {
  /** With false, the call does not keep the process running. */
  ref?: boolean;
}

/** The filters of a list or of the events, as the Engine API takes them. */
export type Filters = Record<string, string[]>;

/** The result of createOrGet(): an owned handle when this call created the resource. */
export type Created<Key extends string, Owned, Found> =
  | ({ created: true } & Record<Key, Owned>)
  | ({ created: false } & Record<Key, Found>);

export interface Containers {
  create(
    body: ContainerCreateRequest,
    options?: RequestOptions & { name?: string; platform?: string },
  ): Promise<OwnedContainer>;
  /** Creates the container, or gives the one that has the name. The container that exists wins. */
  createOrGet(
    body: ContainerCreateRequest,
    options: RequestOptions & { name: string; platform?: string },
  ): Promise<Created<'container', OwnedContainer, Container>>;
  /** Create, attach, start, wait, remove. A cancel also removes the container. */
  run(
    body: ContainerCreateRequest,
    options?: RequestOptions & { name?: string; platform?: string },
  ): Promise<ExecResult>;
  /** One inspect: a handle with the ID of the engine, or undefined for 404. */
  find(
    nameOrId: string,
    options?: RequestOptions,
  ): Promise<Container | undefined>;
  /** One inspect: the answer of the engine, or undefined for 404. */
  inspect(
    nameOrId: string,
    options?: RequestOptions,
  ): Promise<ContainerInspectResponse | undefined>;
  list(
    options?: RequestOptions & { all?: boolean; filters?: Filters },
  ): Promise<ContainerSummary[]>;
}

/** A container, by the ID that the engine gave it. It has no disposal. */
export class Container {
  readonly id: string;
  inspect(options?: RequestOptions): Promise<ContainerInspectResponse>;
  /** Resolves for 304 (already running). A start during a removal rejects with ContainerNotFoundError. */
  start(options?: RequestOptions): Promise<void>;
  /** Resolves for 304 (already stopped). t: seconds before the engine kills the main process. */
  stop(options?: RequestOptions & { t?: number }): Promise<void>;
  restart(options?: RequestOptions & { t?: number }): Promise<void>;
  kill(
    processSignal?: string /* default 'SIGKILL' */,
    options?: RequestOptions,
  ): Promise<void>;
  pause(options?: RequestOptions): Promise<void>;
  unpause(options?: RequestOptions): Promise<void>;
  /** Rejects with NameConflictError when another container has the name. */
  rename(name: string, options?: RequestOptions): Promise<void>;
  wait(
    options?: RequestOptions & {
      condition?: 'not-running' | 'next-exit' | 'removed';
    },
  ): Promise<ContainerWaitResponse>;
  /** An image of the container. reference: 'repository:tag'. */
  commit(
    options?: RequestOptions & {
      reference?: string;
      comment?: string;
      changes?: string[];
      pause?: boolean;
    },
  ): Promise<ImageID>;
  /** Resolves for 404. */
  remove(
    options?: RequestOptions & { force?: boolean; v?: boolean },
  ): Promise<void>;
  /** The published binding of a port of the container; undefined when it is not published. */
  port(
    containerPort: number,
    protocol?: 'tcp' | 'udp',
    options?: RequestOptions,
  ): Promise<{ host: string; port: number } | undefined>;

  logs(options?: RequestOptions & LogQuery): Promise<Output>;
  readLogs(options?: RequestOptions & LogQuery): AsyncIterable<OutputChunk>;
  followLogs(options?: RequestOptions & LogQuery): AsyncIterable<OutputChunk>;
  exec(
    body: ExecConfig,
    options?: RequestOptions & { stdin?: string | Uint8Array },
  ): Promise<ExecResult>;
  /** `ref: false`: the command does not keep the process running. The call does until it resolves. */
  spawn(
    body: ExecConfig,
    options?: RequestOptions & { stdin?: boolean },
  ): Promise<ExecProcess>;
  /** Attach before start() to get all output. `ref: false`: the attach does not keep the process running. The call does until it resolves. */
  attach(
    options?: RequestOptions & { stdin?: boolean },
  ): Promise<ContainerProcess>;

  /** undefined for 404: a missing path or a missing container. */
  stat(
    path: string,
    options?: RequestOptions,
  ): Promise<ContainerPathStat | undefined>;
  /** The bytes of one regular file. */
  readFile(path: string, options?: RequestOptions): Promise<Uint8Array>;
  /** One archive, extracted in the deepest directory that exists. */
  writeFiles(files: ContainerFile[], options?: RequestOptions): Promise<void>;
  /** The same, with each entry and each directory that the write creates given to the user of the container. */
  writeFiles(
    files: ContainerUserFile[],
    options: RequestOptions & { copyUIDGID: true },
  ): Promise<void>;
  getArchive(
    path: string,
    options?: RequestOptions,
  ): Promise<ReadableStream<Uint8Array>>;
  putArchive(
    directory: string,
    archive: ReadableStream<Uint8Array> | Uint8Array,
    options?: RequestOptions & {
      copyUIDGID?: boolean;
      noOverwriteDirNonDir?: boolean;
    },
  ): Promise<void>;
}

/** A container that this handle created. Disposal removes it with its anonymous volumes. */
export class OwnedContainer extends Container implements AsyncDisposable {
  /** remove({ force: true, v: true }) */
  [Symbol.asyncDispose](): Promise<void>;
}

export interface LogQuery {
  tail?: number | 'all';
  since?: number;
  timestamps?: boolean;
}

export type ContainerFile =
  | {
      path: string;
      data: string | Uint8Array;
      mode?: number;
      uid?: number;
      gid?: number;
    }
  | {
      path: string;
      directory: true;
      mode?: number;
      uid?: number;
      gid?: number;
    };

export type ContainerUserFile =
  | {
      path: string;
      data: string | Uint8Array;
      mode?: number;
      uid?: never;
      gid?: never;
    }
  | {
      path: string;
      directory: true;
      mode?: number;
      uid?: never;
      gid?: never;
    };

export interface OutputChunk {
  stream: 'stdout' | 'stderr';
  data: Uint8Array;
}

export interface Output {
  stdout: string;
  stderr: string;
  /** Standard output and standard error, in the order of the engine. */
  output: string;
}

export interface ExecResult extends Output {
  exitCode: number;
}

/** The output of an exec or of an attached container: chunks in the order of the engine, given once. */
export interface ContainerProcess extends AsyncIterable<OutputChunk> {
  /** Present with { stdin: true }. Only close() ends the input; an empty write is dropped. */
  readonly stdin: WritableStream<Uint8Array> | undefined;
  readonly exitCode: Promise<number>;
  /** Reads each chunk and gives the result. */
  collect(): Promise<ExecResult>;
}

/** The container process of an exec, from spawn(). */
export interface ExecProcess extends ContainerProcess {
  /** The ID of the exec. */
  readonly id: string;
  /** GET /exec/{id}/json. Pid is 0 until the engine starts the process. A removed container rejects with ContainerNotFoundError. */
  inspect(options?: RequestOptions): Promise<ExecInspectResponse>;
}

export interface Volumes {
  /** Rejects with NameConflictError when the name is taken. */
  create(
    body?: VolumeCreateRequest,
    options?: RequestOptions,
  ): Promise<OwnedVolume>;
  createOrGet(
    body: VolumeCreateRequest & { Name: string },
    options?: RequestOptions,
  ): Promise<Created<'volume', OwnedVolume, Volume>>;
  find(name: string, options?: RequestOptions): Promise<Volume | undefined>;
  list(
    options?: RequestOptions & { filters?: Filters },
  ): Promise<VolumeInspect[]>;
}

export class Volume {
  readonly name: string;
  inspect(options?: RequestOptions): Promise<VolumeInspect>;
  /** Resolves for 404. Rejects with VolumeInUseError while a container uses the volume. */
  remove(options?: RequestOptions & { force?: boolean }): Promise<void>;
}

export class OwnedVolume extends Volume implements AsyncDisposable {
  /** remove() */
  [Symbol.asyncDispose](): Promise<void>;
}

export interface Networks {
  create(
    body: NetworkCreateRequest,
    options?: RequestOptions,
  ): Promise<OwnedNetwork>;
  createOrGet(
    body: NetworkCreateRequest,
    options?: RequestOptions,
  ): Promise<Created<'network', OwnedNetwork, Network>>;
  find(
    nameOrId: string,
    options?: RequestOptions,
  ): Promise<Network | undefined>;
  list(
    options?: RequestOptions & { filters?: Filters },
  ): Promise<NetworkSummary[]>;
  /** Deletes the networks that `filters` selects, except each one that a container uses. */
  prune(
    options?: RequestOptions & { filters?: Filters },
  ): Promise<NetworkPruneResponse>;
}

export class Network {
  readonly id: string;
  inspect(options?: RequestOptions): Promise<NetworkInspect>;
  connect(
    container: Container,
    endpoint?: NetworkConnectRequest['EndpointConfig'],
    options?: RequestOptions,
  ): Promise<void>;
  disconnect(
    container: Container,
    options?: RequestOptions & { force?: boolean },
  ): Promise<void>;
  /** Resolves for 404. */
  remove(options?: RequestOptions): Promise<void>;
}

export class OwnedNetwork extends Network implements AsyncDisposable {
  /** remove() */
  [Symbol.asyncDispose](): Promise<void>;
}

export type BuildFile =
  | { path: string; data: string | Uint8Array; mode?: number }
  | { path: string; directory: true; mode?: number };

export type BuildContext =
  | { directory: string }
  | { files: BuildFile[] }
  | { archive: ReadableStream<Uint8Array> | Uint8Array };

export interface Images {
  /** undefined for 404. A platform needs API 1.49. */
  inspect(
    reference: string,
    options?: RequestOptions & { platform?: OCIPlatform },
  ): Promise<ImageInspect | undefined>;
  list(
    options?: RequestOptions & { all?: boolean; filters?: Filters },
  ): Promise<ImageSummary[]>;
  pull(
    reference: string,
    options?: RequestOptions & {
      platform?: string;
      auth?: AuthConfig;
    },
  ): Promise<void>;
  /** Gives the image a second name, such as a registry name before a push. target: 'repository:tag'. */
  tag(
    reference: string,
    target: string,
    options?: RequestOptions,
  ): Promise<void>;
  push(
    reference: string,
    options: RequestOptions & { auth: AuthConfig },
  ): Promise<void>;
  /** A tar archive of the images, as `docker save` writes it. One platform needs API 1.48, more than one 1.52. */
  save(
    references: string[],
    options?: RequestOptions & {
      platform?: OCIPlatform | OCIPlatform[];
    },
  ): Promise<ReadableStream<Uint8Array>>;
  /** One platform needs API 1.48, more than one 1.52. */
  load(
    archive: ReadableStream<Uint8Array> | Uint8Array,
    options?: RequestOptions & {
      platform?: OCIPlatform | OCIPlatform[];
    },
  ): Promise<void>;
  /** Builds with BuildKit and no session: pull each base image first. An error in the progress is a BuildFailedError. */
  build(
    context: BuildContext,
    options?: RequestOptions & {
      dockerfile?: string;
      t?: string | string[];
      buildargs?: Record<string, string>;
      labels?: Record<string, string>;
      platform?: string;
      target?: string;
      nocache?: boolean;
    },
  ): Promise<ImageID>;
  /** Resolves for 404. */
  remove(
    reference: string,
    options?: RequestOptions & { force?: boolean; noprune?: boolean },
  ): Promise<void>;
  /** Deletes the images that no container uses and that `filters` selects. */
  prune(
    options?: RequestOptions & { filters?: Filters },
  ): Promise<ImagePruneResponse>;
}

/** The base of every error of the package. */
export class DockerError extends Error {}

export class ConnectionFailedError extends DockerError {
  readonly host: string;
}

/** The client was disposed, so it closed this connection to the engine. */
export class ClientDisposedError extends DockerError {}

export class UnsupportedHostError extends DockerError {
  readonly host: string;
}

export class ContextNotFoundError extends DockerError {
  readonly context: string;
}

export class UnsupportedEngineError extends DockerError {
  readonly host: string;
  /** The highest API version of the engine. */
  readonly engineVersion: string;
  /** The lowest API version that the package, or the call, needs. */
  readonly minimumVersion: string;
}

/** A write to the standard input failed before the output ended, and output can be lost. */
export class IncompleteOutputError extends DockerError {
  /** The exit code of the command. */
  readonly exitCode: number;
}

/** The base of every answer of the engine that is an error. */
export class DockerEngineError extends DockerError {
  /** The HTTP status; undefined for an error in the progress of a pull, a push or a load. */
  readonly status: number | undefined;
  /** The request that got the error. */
  readonly request: { readonly method: string; readonly path: string };
}

export class ContainerNotFoundError extends DockerEngineError {
  readonly container: string;
}
export class ContainerNotRunningError extends DockerEngineError {
  readonly container: string;
  /** From an inspect after the answer: 'created', 'exited', 'paused', 'restarting', 'removing' or 'dead'. */
  readonly state: string;
}
export class ContainerRunningError extends DockerEngineError {
  readonly container: string;
}
export class NameConflictError extends DockerEngineError {
  readonly kind: 'container' | 'network' | 'volume';
  /** The name that another resource has. Not `name`: that is the name of the error class. */
  readonly takenName: string;
}
export class ImageNotFoundError extends DockerEngineError {
  readonly image: string;
}
export class NetworkNotFoundError extends DockerEngineError {
  readonly network: string;
}
export class VolumeNotFoundError extends DockerEngineError {
  readonly volume: string;
}
export class BindSourceNotFoundError extends DockerEngineError {
  /** The path on the engine's host. */
  readonly source: string;
}
export class VolumeInUseError extends DockerEngineError {
  readonly volume: string;
}
export class NetworkInUseError extends DockerEngineError {
  readonly network: string;
  /** The IDs of the connected containers, from an inspect after the 403. */
  readonly containers: string[];
}
export class ImageInUseError extends DockerEngineError {
  readonly image: string;
}
export class PathNotFoundError extends DockerEngineError {
  readonly container: string;
  readonly path: string;
}
export class NotAFileError extends DockerEngineError {
  readonly container: string;
  readonly path: string;
  /** The kind of the entry: 'directory', 'symlink', 'link' or 'other'. */
  readonly kind: 'directory' | 'symlink' | 'link' | 'other';
}
export class ReadOnlyPathError extends DockerEngineError {
  readonly container: string;
  readonly path: string;
}

/** An image build reported an error in its progress; status is undefined. */
export class BuildFailedError extends DockerEngineError {
  /** The name of the step that failed; undefined when no step reported the error. */
  readonly vertex: string | undefined;
  /** The last 64 KiB of the output of that step. */
  readonly output: string;
}

/**
 * The bodies and answers of the Engine API, with the names of its reference, or
 * of Moby where it gives none. `VolumeInspect` is the volume, because `Volume`
 * is the handle.
 */
export type {
  AuthConfig,
  ContainerConfig,
  ContainerCreateRequest,
  ContainerCreateResponse,
  ContainerInspectResponse,
  ContainerPathStat,
  ContainerState,
  ContainerSummary,
  ContainerWaitResponse,
  DeviceMapping,
  DeviceRequest,
  EndpointSettings,
  EventMessage,
  ExecConfig,
  ExecInspectResponse,
  HostConfig,
  IPAM,
  ImageDeleteResponseItem,
  ImageID,
  ImageInspect,
  ImagePruneResponse,
  ImageRootFS,
  ImageSummary,
  Mount,
  MountPoint,
  NetworkConnectRequest,
  NetworkCreateRequest,
  NetworkInspect,
  NetworkPruneResponse,
  NetworkSummary,
  NetworkingConfig,
  OCIPlatform,
  PortBinding,
  SystemInfo,
  Ulimit,
  VolumeCreateRequest,
  VolumeInspect,
  VolumeListResponse,
} from './engine-api.ts';

// Other types that the declarations use. EngineClient and Transport are types
// only: a program can name them, and cannot construct them.
export type {
  ContainerProcessOptions,
  ExecProcessOptions,
} from './container-process.ts';
export type { AnswerGuard } from './engine-answers.ts';
export type {
  EngineClient,
  EngineQuery,
  EngineRequestOptions,
  EngineResponse,
  HijackedConnection,
} from './engine-client.ts';
export type { EngineErrorAnswer, EngineRequest } from './errors.ts';
export type { PlatformOption } from './images.ts';
export type { Dialer, EngineConnection, Transport } from './transport.ts';
```

`ContainerCreateRequest` is the body of `POST /containers/create`: `ContainerConfig` with `HostConfig` and `NetworkingConfig`, as `container.CreateRequest` of Moby names it. `ContainerPathStat` is the JSON of the header `X-Docker-Container-Path-Stat`, as `container.PathStat` of Moby names it.

Each call sends these requests of the Engine API:

| Call                                                                                     | Request                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Docker.connect()`                                                                       | `GET /_ping`                                                                                                                                                                                                                      |
| `docker.info()`                                                                          | `GET /info`                                                                                                                                                                                                                       |
| `docker.events()`                                                                        | `GET /events`                                                                                                                                                                                                                     |
| `docker.watch()`                                                                         | `GET /info` when no `since` is given, then `GET /events`                                                                                                                                                                          |
| `containers.create()`, `createOrGet()`                                                   | `POST /containers/create`, and `GET /containers/{id}/json` after a 409                                                                                                                                                            |
| `containers.run()`                                                                       | `create`, `attach`, `start`, `wait`, `DELETE /containers/{id}`                                                                                                                                                                    |
| `containers.find()`, `containers.inspect()`, `container.inspect()`, `container.port()`   | `GET /containers/{id}/json`                                                                                                                                                                                                       |
| `containers.list()`                                                                      | `GET /containers/json`                                                                                                                                                                                                            |
| `start()`, `stop()`, `restart()`, `kill()`, `pause()`, `unpause()`, `rename()`, `wait()` | `POST /containers/{id}/start`, `/stop`, `/restart`, `/kill`, `/pause`, `/unpause`, `/rename`, `/wait`                                                                                                                             |
| `container.remove()`                                                                     | `DELETE /containers/{id}`                                                                                                                                                                                                         |
| `container.commit()`                                                                     | `POST /commit`                                                                                                                                                                                                                    |
| `container.logs()`, `readLogs()`, `followLogs()`                                         | `GET /containers/{id}/logs`                                                                                                                                                                                                       |
| `container.attach()`                                                                     | `POST /containers/{id}/attach` (hijacked)                                                                                                                                                                                         |
| `container.exec()`, `spawn()`                                                            | `POST /containers/{id}/exec`, `POST /exec/{id}/start` (hijacked), `GET /exec/{id}/json`                                                                                                                                           |
| `container.stat()`, `readFile()`, `getArchive()`                                         | `HEAD`, `GET /containers/{id}/archive`                                                                                                                                                                                            |
| `container.writeFiles()`, `putArchive()`                                                 | `PUT /containers/{id}/archive`                                                                                                                                                                                                    |
| `volumes.*`, `volume.*`                                                                  | `POST /volumes/create`, `GET /volumes/{name}`, `GET /volumes`, `DELETE /volumes/{name}`                                                                                                                                           |
| `networks.*`, `network.*`                                                                | `POST /networks/create`, `GET /networks/{id}`, `GET /networks`, `POST /networks/{id}/connect`, `/disconnect`, `DELETE /networks/{id}`, `POST /networks/prune`                                                                     |
| `images.*`                                                                               | `GET /images/{name}/json`, `GET /images/json`, `POST /images/create`, `POST /images/{name}/tag`, `POST /images/{name}/push`, `GET /images/get`, `POST /images/load`, `DELETE /images/{name}`, `POST /images/prune`, `POST /build` |

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-the-client-speaks-the-engine-api-not-the-docker-cli.md): the client speaks the Engine API, not the Docker CLI.
- [ADR 0002](./docs/adr/0002-the-engine-is-the-one-that-the-docker-cli-selects.md): the engine is the one that the Docker CLI selects.
- [ADR 0003](./docs/adr/0003-the-package-leads-and-the-repositories-change.md): the package leads, and the repositories change.
- [ADR 0004](./docs/adr/0004-a-handle-owns-its-container-only-when-it-created-it.md): a handle owns its container only when it created it.
- [ADR 0005](./docs/adr/0005-output-is-one-stream-of-chunks-and-only-a-close-ends-the-input.md): output is one stream of chunks, and only a close ends the input.
- [ADR 0006](./docs/adr/0006-files-move-through-the-archive-requests-not-through-exec.md): files move through the archive requests, not through exec.
- [ADR 0007](./docs/adr/0007-an-error-has-its-own-class-when-the-caller-handles-it-differently.md): an error has its own class when the caller handles it differently.
- [ADR 0008](./docs/adr/0008-hostconfig-grows-field-by-field-from-the-engine-api-reference.md): HostConfig grows field by field from the Engine API reference.
- [ADR 0009](./docs/adr/0009-a-platform-below-its-api-version-fails-and-is-not-ignored.md): a platform below its API version fails, and is not ignored.
- [ADR 0010](./docs/adr/0010-ssh-gets-the-options-of-the-docker-cli-and-the-flags-of-the-caller.md): ssh gets the options of the Docker CLI and the flags of the caller.
- [ADR 0011](./docs/adr/0011-only-a-failure-before-the-answer-is-a-connection-failure.md): only a failure before the answer is a connection failure.
- [ADR 0012](./docs/adr/0012-a-reset-ends-the-output-and-a-failed-write-is-an-error-only-when-output-can-be-lost.md): a reset ends the output, and a failed write is an error only when output can be lost.
- [ADR 0013](./docs/adr/0013-a-stat-of-a-missing-path-or-container-is-undefined-in-one-request.md): a stat of a missing path or container is undefined in one request.
- [ADR 0014](./docs/adr/0014-output-framing-follows-the-tty-setting-as-the-docker-cli-chooses-it.md): output framing follows the TTY setting, as the Docker CLI chooses it.
- [ADR 0015](./docs/adr/0015-an-ssh-engine-is-reached-through-zukhruf-ssh-in-the-node-process.md): an SSH engine is reached through @zukhruf/ssh in the Node process.
- [ADR 0016](./docs/adr/0016-an-image-build-sends-a-tar-context-to-buildkit-through-the-engine-api-and-the-caller-pulls-each-base-image-first.md): an image build sends a tar context to BuildKit through the Engine API, and the caller pulls each base image first.
- [ADR 0017](./docs/adr/0017-watch-opens-a-node-stream-of-events-at-the-engine-clock-before-its-request-so-it-loses-no-event-after-it-resolves.md): watch() opens a Node stream of events at the engine clock before its request, so it loses no event after it resolves.
- [ADR 0018](./docs/adr/0018-a-connect-to-a-unix-socket-whose-queue-is-full-connects-again-for-at-most-a-quarter-second.md): a connect to a Unix socket whose queue is full connects again for at most a quarter second.
- [ADR 0019](./docs/adr/0019-a-killed-test-process-leaves-nothing-because-its-reaper-ends-with-its-hold-not-with-an-age.md): a killed test process leaves nothing, because its reaper ends with its hold, not with an age.
- [ADR 0020](./docs/adr/0020-a-get-or-head-whose-kept-connection-closes-before-the-answer-goes-once-more-on-a-new-connection.md): a GET or HEAD whose kept connection closes before the answer goes once more on a new connection.
- [ADR 0021](./docs/adr/0021-ref-false-holds-for-a-whole-call-and-an-attach-or-a-spawn-keeps-the-process-until-it-resolves.md): ref: false holds for a whole call, and an attach or a spawn keeps the process until it resolves.

**Copied code**

- [docs/copied-code.md](./docs/copied-code.md): the code that is in two places, and where.

## What each repository changes

The package leads. Each repository below changes to fit it, with no adapter. Each change is a backlog item in that repository.

| Repository                               | Change                                                                                                                                                                        | Backlog      |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `@zukhruf/testing/docker`                | Done: rebuilt on the package. `reuse()` is `DockerOwner.reuse()` of `@zukhruf/docker-reaper`, which uses `createOrGet()`. Handles are owned or found.                         | #2752        |
| text2sql finders                         | Done: `Docker.contexts()`, `containers.list()` and `find()`, `ConnectionFailedError` in place of the fixed sockets                                                            | #2754        |
| text2sql daemon tests                    | Done: `@zukhruf/testing/docker` in place of the CLI by hand                                                                                                                   | #2755        |
| text2sql desktop tests                   | Done: `images.inspect()`, `pull()`, `save()`                                                                                                                                  | #2756        |
| text2sql artifacts volume adapter        | `writeFiles()`, `readFile()` and `stat()` in place of base64 through exec                                                                                                     | #2757        |
| `@deepagents/context` sandbox            | Done: `createOrGet()` for named sandboxes, the files API in place of base64 in arguments, container processes in place of two streams, status codes in place of stderr checks | #2760        |
| `@deepagents/toolbox`, `convert-to-gguf` | Done: `find()` and `exec()`, `containers.run()`                                                                                                                               | #2761        |
| sdk-it `e2e/docker.ts`                   | Done: removal                                                                                                                                                                 | #2764        |
| finetuning                               | Done: `create()`, `port()`, `logs()`; test cleanup through `@zukhruf/testing`. `docker image prune` stays on the CLI until #4056                                              | #2765        |
| april                                    | Done: `createOrGet()`, and `watch()` for the health of the container: the stream opens before the start, and one `inspect()` sees a change that came before it                | #2766, #6139 |
| serverize                                | Networks, `images.load()`, `pull()` and `push()` with `auth`, `writeFiles()`, `followLogs()`                                                                                  | #2769        |
