# Docker

A client for the Docker Engine API. It selects an engine the way the Docker CLI does, and it sends HTTP requests to that engine. It owns no policy: which engine a product uses, and what its containers do, stay in the product. Cancel and signal have the meanings that [the async glossary](../async/CONTEXT.md) gives them.

## Language

**Engine**:
The Docker daemon that a client sends its requests to. A `Docker` client keeps the engine it connected to.
_Avoid_: Daemon, server, host (for the engine itself)

**Engine API**:
The HTTP API of the engine, as the [Engine API reference](https://docs.docker.com/reference/api/engine/) documents it. The Docker CLI is a client of this API too.
_Avoid_: Docker API, REST API

**Host**:
The address of an engine, as a URL: `unix:///var/run/docker.sock`, `npipe:////./pipe/docker_engine`, `ssh://user@machine`, or `ssh://user@machine/var/run/docker.sock`. A path in an `ssh://` host names the engine socket on the SSH server, as in the connection helper of the Docker CLI (`parseHost` in `src/host.ts`, #4845). Docker uses the same word in `DOCKER_HOST` and in the `Host` field of a context.
_Avoid_: Endpoint (a context groups a host with its TLS settings into an endpoint), socket (one kind of host)

**Engine socket**:
The unix socket of the engine on the SSH server, to which each SSH channel goes. A path in the `ssh://` host names it. With no path, `Docker.connect` asks the Docker CLI on the server for it: a session runs `docker context inspect` there ([ADR 0002](./docs/adr/0002-the-engine-is-the-one-that-the-docker-cli-selects.md)). `SshHost.socketPath` holds the path of the host, or `undefined` (#4845).

**Context**:
A name for a host, as `docker context` keeps it. The `default` context is not in the context store: its host is `DOCKER_HOST`, or the default host of the platform.

**Context store**:
The directory where the Docker CLI keeps its contexts: `contexts/meta/<sha256 of the name>/meta.json` in the Docker configuration directory (`DOCKER_CONFIG`, or `~/.docker`).

**Current context**:
The context that the Docker CLI selects when a command names none: `DOCKER_CONTEXT`, else `currentContext` in `config.json`, else `default`. When `DOCKER_HOST` is set, the CLI uses the `default` context with that host, whatever the current context is.

**SSH channel**:
What carries an HTTP connection to an SSH engine: a `direct-streamlocal@openssh.com` channel of the client's SSH connection (its own, or the one that the processes of the user share by ControlMaster) to the engine socket, which `@zukhruf/ssh` opens inside the Node process (ADR 0015). The Docker CLI uses a connection helper instead: an `ssh` process that starts `docker system dial-stdio` on the remote machine.
_Avoid_: Connection helper (the old transport), tunnel, port forward (a forward of a container's port is another thing)

**API version**:
The version of the Engine API in the path of each request, as in `/v1.51/containers/json`. The client negotiates it once, when it connects: it uses the lower of its own highest version and the engine's `ApiVersion`.

**Connection failure**:
The connection failed before the engine answered. Either it did not open: the socket does not exist, the engine refuses the connection, or the system denies the socket. Or it opened and then died before the answer. Over SSH it includes a login, a host key or a channel that fails, and a keepalive that ends the connection. A stopped Docker Desktop leaves its socket file behind and refuses each connection. A connect to a Unix socket whose queue is full is not a connection failure until the client connected again for at most 250 ms ([ADR 0018](./docs/adr/0018-a-connect-to-a-unix-socket-whose-queue-is-full-connects-again-for-at-most-a-quarter-second.md)). A connection that is lost after the answer started is not a connection failure. A GET or HEAD whose kept connection closes before any answer is one only after its one extra try on a new connection fails too (ADR 0020). Docker's Go client uses the same term (`IsErrConnectionFailed`) with the same limits.
_Avoid_: Engine down, offline, unavailable

**Handle**:
An object that names one container, volume or network on one engine. A container handle and a network handle name it by the ID that the engine gave it, never by a name. A volume has no ID, so its handle names it by its name.
_Avoid_: Instance, reference, wrapper

**Owned handle**:
A handle from the call that created its container, volume or network. Only an owned handle has a disposal, and its disposal removes what it names. A handle from `find()`, or from `createOrGet()` that found the resource, is not owned.
_Avoid_: Managed, attached

**Creation label**:
A label with a random value that `volumes.create()` adds. The Engine API answers a create with a taken volume name with the existing volume, so the label of the answer tells a new volume from an existing one.

**Hijacked connection**:
An HTTP connection that the engine upgrades to a two-way stream of bytes, for attach and for the start of an exec.

**Multiplexed stream**:
The format of the output of a container that has no TTY: frames, each with an 8-byte header. The first byte of the header is the stream (0 stdin, 1 stdout, 2 stderr), the next three bytes are zero, and the last four bytes are the length of the frame, big-endian. The media type is `application/vnd.docker.multiplexed-stream`.
_Avoid_: Docker stream, framed output

**Raw stream**:
The output of a container that has a TTY. It has no frames, and standard output and standard error are one stream.

**Exec**:
A command that the engine runs in a running container, next to its main process. The Engine API has no request that stops an exec.
_Avoid_: Docker exec (the CLI command), job

**Container process**:
An exec or an attached container, as the client sees it: one stream of output chunks, a writable standard input when it has one, and the exit code when it ends.
_Avoid_: Subprocess, child process (both run on this machine)

**Exec process**:
The container process of an exec, as `spawn()` gives it: a container process with the ID of the exec and an inspect of its state. An attached container has no exec, so it is a container process and not an exec process.

**Output chunk**:
One piece of output of a container process: its stream (`stdout` or `stderr`) and its bytes. The chunks come in the order of the engine, and each chunk comes once.
_Avoid_: Event (an event is a message of `GET /events`), frame (the unit of the multiplexed stream on the connection)

**End of output**:
The end of the output chunks of a container process: the engine closes its side of the hijacked connection, or, on a Unix socket or a named pipe, resets it (`ECONNRESET`). The exit code comes from the engine, not from the connection.
_Avoid_: EOF (one way to make the end)

**Incomplete output**:
Output of a container process that can be lost: a write to the standard input failed before the end of output, when no output had come or the caller had not taken the output. Node then closes the connection with the output that is still on the way. The call rejects with `IncompleteOutputError`.
_Avoid_: Lost output (a command that prints nothing lost nothing)

**End of input**:
The close of the standard input of a container process. The command then reads the end of its input. Only a close ends the input: the client drops an empty write.
_Avoid_: EOF write, half-close (one way to make the end on one kind of host)

**Archive**:
A tar stream of files that the engine reads from a container or writes into it, through `/containers/{id}/archive`. `docker cp` uses the same requests.
_Avoid_: Tarball, copy

**Build context**:
The files that an image build can read, which `images.build()` sends to the engine as one tar archive in the body of `POST /build`: files in memory, a folder filtered by its `.dockerignore`, or a tar archive of the caller ([ADR 0016](./docs/adr/0016-an-image-build-sends-a-tar-context-to-buildkit-through-the-engine-api-and-the-caller-pulls-each-base-image-first.md)). It is not a **Context**.
_Avoid_: Context (that is a name for a host)

**Event**:
A message of `GET /events`: an action of the engine on a container, image, volume or network, such as `start` or `health_status: healthy`.
_Avoid_: Notification

**Engine clock**:
The clock of the machine that runs the engine. `SystemTime` of `GET /info`, the `since` of `GET /events` and the `time` of an event are on it. It can differ from the clock of the process that sends the requests ([ADR 0017](./docs/adr/0017-watch-opens-a-node-stream-of-events-at-the-engine-clock-before-its-request-so-it-loses-no-event-after-it-resolves.md)).
_Avoid_: Server time, daemon time

**Platform**:
The operating system and the CPU architecture that an image is for, as the OCI image index names them: `os`, `architecture` and `variant`, such as `linux`, `arm64` and `v8`. A multi-platform image has one manifest for each platform.
_Avoid_: Arch (one part of a platform)

**Image store**:
The place where the engine keeps its images. The containerd image store keeps each platform of an image under one name. The classic image store keeps one platform for each name. Docker Desktop uses the containerd image store.
