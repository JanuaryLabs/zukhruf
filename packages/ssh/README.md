# @zukhruf/ssh

> Public from 0.8.29, the first version on npm, as `@zukhruf/docker` moves onto it. Ezz accepted each ADR (backlog #4503).

An SSH client and server that run inside the Node process. A client connects to an SSH server, runs commands in sessions, and dials sockets and ports on the remote host. It reads the user's `~/.ssh/config` through `ssh -G`, checks host keys against the known hosts, and signs with the agent. The types follow Go's [`golang.org/x/crypto/ssh`](https://pkg.go.dev/golang.org/x/crypto/ssh) and its subpackages, and the protocol is [ssh2](https://github.com/mscdex/ssh2) ([ADR 0001](./docs/adr/0001-the-scope-and-the-name-of-gos-ssh-package.md), [ADR 0003](./docs/adr/0003-ssh2-speaks-the-protocol.md)).

No helper process carries a connection. The connection is a TCP connection of the Node process. When that process dies, also by `SIGKILL`, the kernel closes the TCP connection, and the SSH server closes each channel and each socket that a channel opened. No process of the connection is left on either machine. A remote command of a session ends only when it reads the end of its input or exits by itself ([Run a command](#run-a-command)). Through an `ssh` child, a dead owner reached the remote side only as EOF, and 203 `ssh … docker system dial-stdio` processes stayed alive on one laptop (backlog #4503, [ADR 0002](./docs/adr/0002-the-connection-runs-in-the-node-process-and-no-helper-process-carries-it.md)).

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/ssh
```

With npm's `strict-allow-scripts`, add `"ssh2": false` and `"cpu-features": false` to `allowScripts`: ssh2's optional native parts stay unbuilt, and ssh2 runs in JavaScript ([Why not an npm package](#why-not-an-npm-package)).

```ts
import { OpenSshConfig } from '@zukhruf/ssh/config';

const config = await OpenSshConfig.resolve('mac-mini', {
  environment: process.env,
});
await using client = await config.dial({ clock: globalThis });
const uname = await client.newSession().output('uname -sr');
console.log(String(uname).trim());
```

The package has five import paths, after Go's subpackages:

| Import path               | What it has                                                                          | Go                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `@zukhruf/ssh`            | `Client`, `ClientConfig`, `Session`, `RemoteListener`, keys, `ServerConn`            | `ssh`                                                                                                                                      |
| `@zukhruf/ssh/agent`      | `AgentClient`, a client of an agent on a socket that the caller connected            | `ssh/agent`                                                                                                                                |
| `@zukhruf/ssh/knownhosts` | `KnownHosts`, `KeyError`, `RevokedError`                                             | `ssh/knownhosts`                                                                                                                           |
| `@zukhruf/ssh/config`     | `OpenSshConfig`: the settings of OpenSSH for a destination, through `ssh -G`         | none; tools do it ([ADR 0004](./docs/adr/0004-openssh-resolves-the-config-through-ssh-g.md))                                               |
| `@zukhruf/ssh/control`    | `ControlMaster`, `ControlClient`, `ChannelOpener`: one connection for many processes | none; OpenSSH's `ControlMaster` ([ADR 0012](./docs/adr/0012-a-control-master-serves-the-channels-of-one-connection-to-other-processes.md)) |

Only `@zukhruf/ssh/config` needs the `ssh` binary.

## Connect with the settings of OpenSSH

`OpenSshConfig.resolve(destination, options)` runs `ssh -G <flags> -- <destination>`. OpenSSH reads every `Host`, `Match` and `Include` block, and prints the settings. The package makes no connection in this step ([ADR 0004](./docs/adr/0004-openssh-resolves-the-config-through-ssh-g.md)).

```ts
import { OpenSshConfig } from '@zukhruf/ssh/config';

const config = await OpenSshConfig.resolve('ssh://root@box:2222', {
  flags: ['-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2'],
  environment: process.env,
});
console.log(config.hostname, config.port, config.user, config.route.kind);

await using client = await config.dial({
  clock: globalThis,
  signal: AbortSignal.timeout(60_000),
});
```

- The destination is OpenSSH's: `[user@]hostname`, an `ssh://` URI, or a `Host` name of the config. Only an `ssh://` URI carries a port: OpenSSH reads `box:2202` as a hostname.
- The flags are raw flags of `ssh`. They come first, so a flag wins over the config file, as in OpenSSH.
- `environment` is required. `ssh -G` runs with it. The package reads these variables from it: `SSH_AUTH_SOCK`, `HOME`, `SHELL`, the variables that `SendEnv` names, and the `$NAME` of an `IdentityAgent` or `ForwardAgent` value. The package reads no `process.env` ([ADR 0008](./docs/adr/0008-the-environment-and-the-clock-are-inputs.md)).

`config.dial()` connects as OpenSSH would:

1. It follows `config.route`: `direct` goes straight to `hostname:port`, `jump` goes through each jump host of `ProxyJump` ([ADR 0006](./docs/adr/0006-a-jump-host-is-a-connection-through-a-channel-of-the-previous-connection.md)), and `proxy-command` goes over the pipes of a `ProxyCommand` ([ADR 0010](./docs/adr/0010-a-proxycommand-runs-as-the-transport-of-the-connection.md)).
2. It checks the host key against `UserKnownHostsFile` and `GlobalKnownHostsFile`, under `StrictHostKeyChecking` ([Check the host key](#check-the-host-key)).
3. It authenticates with the keys of the agent, then with the identity files that the agent does not hold, as OpenSSH orders them (`pubkey_prepare` in `sshconnect2.c`). With `IdentitiesOnly yes`, it uses only the agent keys of an identity file. It skips a missing identity file, one that it cannot read as a key, and an encrypted one whose key the agent does not hold. It never prompts: no password, no passphrase, no host key question. With `UserKnownHostsFile none`, `accept-new` and `no` add no line and connect.
4. It applies `ConnectTimeout` and `ServerAliveInterval` only when the config or the flags set them ([ADR 0007](./docs/adr/0007-keepalive-and-timeouts-come-only-from-the-resolved-config.md)).
5. It puts each `SetEnv` variable, and each variable of the environment that a `SendEnv` pattern names, in `ClientConfig.sessionEnv`; `SetEnv` wins for a name that both give. Each session sends them first ([Open a terminal](#open-a-terminal)). `ForwardAgent yes` with no `SSH_AUTH_SOCK` in the environment forwards nothing.

## Connect with a config that you build

`Client.dial(address, config)` is Go's `ssh.Dial`. It needs no `ssh` binary and reads no file. The caller gives each input. Its TCP socket sets `TCP_NODELAY`, as OpenSSH does, so each exchange through a channel costs one round trip.

```ts
import { connect } from 'node:net';

import { Client } from '@zukhruf/ssh';
import { AgentClient } from '@zukhruf/ssh/agent';
import { KnownHosts } from '@zukhruf/ssh/knownhosts';

await using socket = connect(process.env.SSH_AUTH_SOCK!);
const agent = new AgentClient(socket);
const knownHosts = await KnownHosts.read([
  `${process.env.HOME}/.ssh/known_hosts`,
]);

await using client = await Client.dial('box.example.com:22', {
  user: 'deploy',
  auth: [{ type: 'publickey', signers: () => agent.signers() }],
  hostKey: (hostname, port, key) => knownHosts.check(hostname, port, key),
  hostKeyAlgorithms: knownHosts.hostKeyAlgorithms('box.example.com', 22),
  clock: globalThis,
});
```

`hostKey` is required, as Go's `HostKeyCallback` is. The package has no default that trusts a key. `clock` is required too ([root ADR 0004](../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md)): give `globalThis` in production, and `createClock()` of `@sinonjs/fake-timers` in a test.

## Run a command

A session runs one command. `run()` waits for the exit status, `output()` also gives stdout, and `combinedOutput()` gives stdout and stderr together. These are Go's `Run`, `Output` and `CombinedOutput`.

```ts
import { ExitError } from '@zukhruf/ssh';

await client.newSession().run('test -d /srv/app');

const listing = await client
  .newSession()
  .output('ls /srv/app')
  .catch((error) => {
    if (
      error instanceof ExitError &&
      error.exit.kind === 'status' &&
      error.exit.exitStatus === 2
    )
      return undefined;
    throw error;
  });
```

A non-zero exit status rejects with `ExitError` whose `exit` is `{ kind: 'status', exitStatus }`. A command that a signal ended rejects with `ExitError` whose `exit` is `{ kind: 'signal', signal, coreDumped, errorMessage }`. The signal is a name of RFC 4254 §6.10, or a name with an `@`: sshd sends `SIG@openssh.com` for each other signal (`sig2name` in OpenSSH's `session.c`, lines 2265-2283 of 10.5p1). A session whose channel closes with no exit status rejects with `ExitMissingError`: the connection or the server ended the command, and the outcome is not known.

A close of the session does not end its command. sshd closes only the pipes of a command without a pty (`session_close_by_channel` in OpenSSH's `session.c`; backlog #4503). To end a command, send it a signal, or run it with a pty, whose close is a hangup.

## Stream the input and the output of a command

`start(command)` opens the channel and returns when the server accepted the command. `stdin`, `stdout` and `stderr` are Node streams. A write to `stdin` that the channel cannot take, because the command exited without reading it, fails `stdin` with `ssh: the channel is closed`, as `EPIPE` fails the stdin of a child process; `wait()` still gives the exit status. They exist from `newSession()`, and data flows after `start()`. The end of `stdin` sends `SSH_MSG_CHANNEL_EOF`, so the command reads the end of its input, and the output stays open.

```ts
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

await using session = client.newSession();
await session.start('docker exec -i db psql -U postgres');
await pipeline(createReadStream('seed.sql'), session.stdin);
await session.wait();
```

`wait()` resolves at exit status 0. It rejects with `ExitError` or `ExitMissingError`, as `run()` does. Output that nothing reads is discarded once `wait()` or `close()` runs, as Go discards the output of a nil `Stdout`: the server sends the channel's close only after its data is read. `close()` resolves when `SSH_MSG_CHANNEL_CLOSE` is sent, as Go's `Close` does, and does not wait for the server's answer, which sshd sends only after the command ends.

## Open a terminal

`setenv` and `requestPty` record a request, and `ClientConfig.agentForwarding` adds `auth-agent-req@openssh.com` to each session. `start()` or `shell()` sends the requests before the command, in this order:

1. `auth-agent-req@openssh.com`, when `agentForwarding` is set.
2. Each `env`: first the variables of `ClientConfig.sessionEnv`, then the variables of `setenv`.
3. `pty-req`.
4. `exec` or `shell`.

The package sends the first request itself. ssh2 sends the others (`exec` and `shell` in `client.js:1192-1308`). The order of `env` and `pty-req` is not the order of OpenSSH. OpenSSH sends `auth-agent-req@openssh.com`, then `pty-req`, then each `env`, then `exec` or `shell` (`ssh_session2_setup` in `ssh.c`, `client_session2_setup` in `clientloop.c`).

The package sends each `env` with no reply wanted, as ssh2 and OpenSSH send it (`reqEnv` in `client.js`, `client_send_env` in `clientloop.c`). So a server that refuses a variable (`AcceptEnv`) ignores it, and `start()` does not fail. Go's `Setenv` is different: it wants a reply, and it returns an error when the server refuses (`ssh/session.go:172-175` of `golang.org/x/crypto` v0.59.0). The package also sends `auth-agent-req@openssh.com` with no reply wanted, as OpenSSH sends it (`ssh.c:2204` of OpenSSH 10.0p1). sshd accepts only the first agent request of a connection, refuses each later one, and gives that one agent socket to every session of the connection (`session.c:2166-2185`). So a refused agent forwarding does not make `start()` fail, and each session gets the agent. ssh2 wants a reply to `pty-req`, so a refused pty rejects `start()` or `shell()`.

```ts
await using session = client.newSession();
session.setenv('LANG', 'en_US.UTF-8');
session.requestPty('xterm-256color', { rows: 40, columns: 120 });
await session.shell();

process.stdin.pipe(session.stdin);
session.stdout.pipe(process.stdout);
process.stdout.on('resize', () =>
  session.windowChange({
    rows: process.stdout.rows,
    columns: process.stdout.columns,
  }),
);
await session.wait();
```

`signal(name)` sends a signal to the command. It takes the names of RFC 4254 §6.10, with no `SIG`: `'INT'`, `'TERM'`, `'KILL'`, `'HUP'`. The server delivers it once the command runs. `start()` resolves when the server accepts the command, which can be before sshd has started it, and sshd drops a signal that finds no process: wait for a sign that the command runs, such as its first output, before you send one.

## Dial a socket on the remote host

`client.dial(network, address)` opens a stream through the server: `'tcp'` to `host:port`, or `'unix'` to the path of a socket on the remote host. It gives a `Duplex`. It is Go's `Client.Dial`. Each call is one channel on the same connection.

```ts
import { request } from 'node:http';

const engine = await client.dial('unix', '/Users/me/.docker/run/docker.sock');
request({ path: '/_ping', createConnection: () => engine }, (response) =>
  console.log(response.statusCode),
).end();

const postgres = await client.dial('tcp', '127.0.0.1:5432');
```

The end of the stream's write side sends channel EOF, as the end of input of a Unix socket. `destroy()` closes the channel, and a write that the channel did not take fails with the error of the destroy, or with Node's `ERR_STREAM_DESTROYED` when it has none. A write that the channel did not take before the remote side closed it fails with `ssh: the channel is closed` once the stream's data is read, as a socket's write fails with `EPIPE`.

A server can refuse a dial. Tailscale SSH allows a `'unix'` dial only under the user's home, `/tmp` and `/run/user/<uid>` (`ssh/tailssh/fwdmonitor.go`, `fwdAllowedSocketPath`). OpenSSH's sshd allows it by default (`AllowStreamLocalForwarding yes`). The dial then rejects with `OpenChannelError`, Go's: `reason` is the RFC 4254 §5.1 name that the server sent (`administratively-prohibited`, `connect-failed`, `unknown-channel-type`, `resource-shortage`, or the number of another code), and `description` is its text. sshd sends `administratively-prohibited` only for a TCP target that its policy denies, and `connect-failed` for each other refusal, a streamlocal one included.

## Forward a local port

The package has no forwarder class, as in Go and Rust ([ADR 0009](./docs/adr/0009-the-caller-forwards-a-local-port-with-node-net-and-client-dial.md)). Listen with `node:net`, and dial for each connection:

```ts
import { type Socket, createServer } from 'node:net';
import { pipeline } from 'node:stream/promises';

import { OpenChannelError } from '@zukhruf/ssh';

async function carry(socket: Socket): Promise<void> {
  const remote = await client
    .dial('tcp', '127.0.0.1:5432')
    .catch((error: unknown) => {
      // The server refused the channel, for example because nothing listens there.
      if (error instanceof OpenChannelError) return undefined;
      throw error;
    });
  if (!remote) return void socket.destroy();
  await Promise.allSettled([
    pipeline(socket, remote),
    pipeline(remote, socket),
  ]);
}

await using server = createServer({ allowHalfOpen: true }, (socket) => {
  void carry(socket);
}).listen(0, '127.0.0.1');
```

## Listen on the remote host

`client.listen(network, address, connectionListener)` asks the server to listen: `tcpip-forward` for `'tcp'`, `streamlocal-forward@openssh.com` for `'unix'`. Each connection to that socket comes to the listener as a `Duplex`. For `'tcp'`, the listener also gets the origin, the address of the peer; a `'unix'` connection has none (`forwarded-streamlocal@openssh.com` carries no origin, OpenSSH `PROTOCOL` §2.4). This is OpenSSH's `ssh -R`, and Go's `Client.Listen`.

```ts
await using listener = await client.listen(
  'tcp',
  '127.0.0.1:0',
  (stream, origin) => {
    stream.end(`hello ${origin}\n`);
  },
);
console.log(listener.address); // 127.0.0.1:<the port that the server chose>
```

The close of the listener sends the cancel request. The close of the client ends every listener.

## Connect through a jump host

`OpenSshConfig#dial` follows a `jump` route by itself: it reaches the first jump host (a `FirstJumpHost`) by that jump host's own route, and each later jump host (a `JumpHost`) through the jump host before it, as OpenSSH does. The root import path gives the step that it uses: `Client.handshake(transport, address, config)` runs the handshake on a stream that the caller gives. It is Go's `NewClientConn` ([ADR 0006](./docs/adr/0006-a-jump-host-is-a-connection-through-a-channel-of-the-previous-connection.md)).

```ts
// jumpConfig and dbConfig are a ClientConfig each.
await using jump = await Client.dial('jump.example.com:22', jumpConfig);
const channel = await jump.dial('tcp', 'db.internal:22');
await using db = await Client.handshake(channel, 'db.internal:22', dbConfig);
```

No process carries the connection to a jump host. When the owner dies, the kernel closes the TCP connection to the first jump host, and each server closes its part of the chain.

## Share one connection between processes

`config.share()` gives a connection that the processes of the user share, by the `ControlMaster` and `ControlPath` of the config, as OpenSSH shares one ([ADR 0013](./docs/adr/0013-processes-share-a-connection-by-controlmaster-and-controlpath-as-openssh-shares-one.md)). Turn sharing on in `~/.ssh/config`, or with flags:

```ts
import { OpenSshConfig } from '@zukhruf/ssh/config';

const config = await OpenSshConfig.resolve('build-box', {
  flags: ['-o', 'ControlMaster=auto', '-o', 'ControlPath=~/.ssh/cm-%C'],
  environment: process.env,
});
// The first process becomes the master; each later one joins it.
await using shared = await config.share({ clock: globalThis });
const listing = await shared.newSession().output('ls /srv/app');
```

Under `ControlMaster auto`, `share()` joins the master at the socket. With no master there, or with a stale socket that a killed master left, it connects and becomes the master. When another process becomes the master first, it keeps a connection of its own. `no` only joins, `yes` only becomes the master, and `ask` or `autoask` rejects. The socket is `ControlPath` with `.zukhruf` after it, so it never meets the socket of an OpenSSH master. The wait for a master's hello lasts at most `ConnectTimeout`.

A master serves while its process uses the connection, or while another process uses it. So a master's process does not exit while another process holds the connection: do not run it under `node --test --test-force-exit`. After `close()`, a master serves until the last process lets go, then it closes the connection. A joined connection keeps its process alive only while ref'd, as a `Client` does: `unref()` lets the process exit, also with an idle channel open. A second `share()` in the master's own process joins that master, and the master does not keep its process alive for it: `unref()` of both connections lets the process exit.

A shared connection opens at most 32 channels at a time; a session opens at once. A dial waits in line for a permit, and gives it back when the open resolves or fails, so channels that stay open never block a new one. The bound is on the connection: a master's bound covers the dials of each process that joined it. A Tailscale SSH server breaks a connection that has hundreds of opens in flight ([ADR 0015](./docs/adr/0015-a-shared-connection-has-at-most-32-channel-opens-in-flight-and-a-permit-ends-with-its-open.md)).

A master can go away while other processes use it: its process ends, crashes or is killed, or a cleaner of `/tmp` removes its socket. The processes that joined it lose only the channels in flight. Each runs the election again, as the next `ssh` does: it joins the master that another process became, becomes the master under `auto`, or connects alone under `no`. A ref'd connection elects at once, so it keeps its process alive; an unref'd one elects at its next channel ([ADR 0013](./docs/adr/0013-processes-share-a-connection-by-controlmaster-and-controlpath-as-openssh-shares-one.md)).

The SSH connection itself can be lost too: the server drops it or closes it, or the keepalive ends it. A holder of `share()` then sees only the channels in flight fail; the next channel opens over a new SSH connection, in every role, also under `ControlPath none`. The connection is a re-dialing connection: it connects again at once while ref'd, and at its next channel while unref'd. A master whose SSH connection ends stops serving at once and removes its socket, so the processes that joined it elect again, as OpenSSH's master exits with its connection ([ADR 0016](./docs/adr/0016-a-shared-connection-connects-again-after-its-ssh-connection-is-lost-in-every-role.md)).

To choose the owner yourself, use the control master directly. `ControlMaster.listen(client, path)` serves the channels of a client on a Unix socket, as OpenSSH's `ControlMaster` and `ControlPath` do. A `ControlClient` in another process dials and runs sessions through it, with the calls of `Client` ([ADR 0012](./docs/adr/0012-a-control-master-serves-the-channels-of-one-connection-to-other-processes.md)):

```ts
import { ControlClient, ControlMaster } from '@zukhruf/ssh/control';

// The process that owns the connection, for example a test runner:
await using master = await ControlMaster.listen(
  client,
  `${socketDirectory}/ssh.sock`,
);

// Each other process:
const shared = new ControlClient(`${socketDirectory}/ssh.sock`);
const listing = await shared.newSession().output('ls /srv/app');
const database = await shared.dial('tcp', '127.0.0.1:5432');
```

Each channel is one connection to the socket, and the close of one closes the other. So a client process that dies closes its channels, and a master process that dies ends every stream of its clients with an error. A master that is killed leaves its socket file, and `listen` on an existing file fails with `EADDRINUSE`: give each run a new directory. Nothing waits on a timer, and a `ControlClient` keeps no connection between two channels. `master.unref()` lets the process exit while the master listens, as Node's `Server#unref`: the master still serves, and `ref()` undoes it. A test runner that serves its run's connection unrefs the master and the client, so the runner exits after its last test. The socket gives the connection to each process that can reach it: put it in a directory that only your user can enter. Its path must fit `sun_path`, 103 characters on macOS and 107 on Linux, or `listen` fails with `EINVAL`: a folder under the home or under `os.tmpdir()` on macOS can be too long, so `@zukhruf/testing` keeps it in `/tmp/zukhruf-testing-<run id>/`. Node.js cannot pass file descriptors, so the protocol is the package's own, not OpenSSH's `PROTOCOL.mux`, and `ssh -S` cannot use the master.

## Check the host key

`KnownHosts` checks a key as Go's `knownhosts` does, and matches a line as OpenSSH does where the two differ ([ADR 0005](./docs/adr/0005-host-keys-are-checked-as-gos-knownhosts-checks-them-under-openssh-stricthostkeychecking.md)). It reads plain names, patterns with `*`, `?` and `!`, hashed names (`|1|`), `[host]:port` for a port other than 22, and `@revoked` lines. `hostKeyAlgorithms()` puts the algorithms of the known keys first, as OpenSSH does, so the server signs with a key that the client knows (golang/go#29286).

A host key callback that adds an unknown key and refuses a changed or revoked one is OpenSSH's `accept-new`:

```ts
import type { HostKeyCallback } from '@zukhruf/ssh';
import { KeyError, KnownHosts } from '@zukhruf/ssh/knownhosts';

const knownHosts = await KnownHosts.read([
  `${process.env.HOME}/.ssh/known_hosts`,
]);
const hostKey: HostKeyCallback = async (hostname, port, key) => {
  try {
    knownHosts.check(hostname, port, key);
  } catch (error) {
    if (!(error instanceof KeyError) || error.want.length > 0) throw error;
    await knownHosts.add(hostname, port, key, { hash: true });
  }
};
```

`@zukhruf/ssh/config` applies OpenSSH's `StrictHostKeyChecking`, and never prompts. `ssh -G` prints `true`, `false`, `ask` or `accept-new` (`multistate_strict_hostkey` in OpenSSH's `readconf.c`): it prints `yes` as `true`, and `no` and its other spelling `off` as `false`. `OpenSshConfig#strictHostKeyChecking` gives each value its config name:

| `strictHostKeyChecking` | `ssh -G` prints | Unknown key                                   | Changed key                                      | Revoked key                          |
| ----------------------- | --------------- | --------------------------------------------- | ------------------------------------------------ | ------------------------------------ |
| `'yes'`                 | `true`          | `KeyError`, `want` empty                      | `KeyError`, `want` lists the known keys          | `RevokedError`                       |
| `'ask'` (the default)   | `ask`           | As `'yes'`                                    | As `'yes'`                                       | `RevokedError`                       |
| `'accept-new'`          | `accept-new`    | Adds the key to the first user file; connects | `KeyError`                                       | `RevokedError`                       |
| `'no'`                  | `false`         | Adds the key to the first user file; connects | Connects, with the restrictions of OpenSSH below | Connects, with the same restrictions |

Under `no`, OpenSSH connects to a host whose key changed or is revoked, but it turns off password and keyboard-interactive auth, agent forwarding, X11 forwarding, each `LocalForward` and `RemoteForward` (`-L`, `-R`) and tunnels. It does not turn off `-W`, the stdio forward that `ProxyJump` uses (`check_host_key` in `sshconnect.c` of OpenSSH 10.5p1: a revoked key at lines 1289-1307, the restrictions at lines 1365-1416). The client does the same ([ADR 0005](./docs/adr/0005-host-keys-are-checked-as-gos-knownhosts-checks-them-under-openssh-stricthostkeychecking.md)):

- `client.dial` works, as `-W` does, so a chain of jump hosts goes on.
- `client.listen` rejects with the host key error (`KeyError`, or `RevokedError` for a revoked key), as OpenSSH cancels `-R`.
- Agent forwarding is off: no session asks for it.
- The client offers no password and no keyboard-interactive auth.

A line is added hashed when `HashKnownHosts` is `yes`. A host that only an `@cert-authority` line trusts fails with `KeyError`: ssh2 offers no certificate host key algorithm ([ADR 0003](./docs/adr/0003-ssh2-speaks-the-protocol.md)).

## Sign with the agent

`AgentClient` speaks the agent protocol over a socket that the caller connected. It is Go's `agent.NewClient`. It lists the keys, signs, adds and removes keys, and locks the agent.

```ts
import { connect } from 'node:net';

import { AgentClient } from '@zukhruf/ssh/agent';

await using socket = connect(process.env.SSH_AUTH_SOCK!);
const agent = new AgentClient(socket);
for (const { key, comment } of await agent.list())
  console.log(key.fingerprint(), comment);
```

Agent forwarding needs a new connection to the agent for each channel that the server opens back, as OpenSSH and Go's `agent.ForwardToRemote` open one. So `ClientConfig.agentForwarding` is a function that connects. When it is set, every session asks for agent forwarding before it starts, as with OpenSSH's `ForwardAgent yes`. Here `config` is a `ClientConfig`, as in [Connect with a config that you build](#connect-with-a-config-that-you-build):

```ts
await using client = await Client.dial('box.example.com:22', {
  ...config,
  agentForwarding: async () => connect(process.env.SSH_AUTH_SOCK!),
});
await client.newSession().run('git clone git@github.com:acme/app.git');
```

`@zukhruf/ssh/config` reads `ForwardAgent` as OpenSSH does ([ADR 0004](./docs/adr/0004-openssh-resolves-the-config-through-ssh-g.md)). It sets `agentForwarding` from `forwardAgent`: for `yes`, a connection to the `SSH_AUTH_SOCK` of the caller's environment; for a socket path, or a `$NAME` of the environment, a connection to that socket; for `no`, nothing. A forwarded agent signs for the remote host, so set `ForwardAgent` only for a host that you trust, as for `ssh`. A `ClientConfig` that the caller builds forwards nothing unless the caller sets `agentForwarding`.

## Bound the start, and find a dead connection

The package has no timeout and no keepalive of its own ([ADR 0007](./docs/adr/0007-keepalive-and-timeouts-come-only-from-the-resolved-config.md)):

- `connectTimeout` is OpenSSH's `ConnectTimeout`. It limits the TCP connect, the banner exchange and the key exchange, on the clock of the config. When it passes, the dial rejects with an `Error` that names the host, the port and the phase it reached, as OpenSSH: `ssh: connect to host 127.0.0.1 port 22: connection timed out during the banner exchange` (or `the TCP connect`, `the key exchange`). Its `cause` is the `DOMException` named `TimeoutError`.
- `keepalive` is OpenSSH's `ServerAliveInterval` and `ServerAliveCountMax`, on the clock of the config: after an interval with no data from the server, the client asks for an answer, and after more than `countMax` such checks with no data, the connection ends with `ssh: keepalive timeout, server <address> not responding`. Without it, a connection to a machine that stops answering hangs a call until its signal aborts, as with OpenSSH.
- `@zukhruf/ssh/config` sets them only from the resolved config, so `~/.ssh/config` and the flags decide.

```ts
// config is a ClientConfig without the two settings.
await using client = await Client.dial('box.example.com:22', {
  ...config,
  connectTimeout: 10_000,
  keepalive: { interval: 10_000, countMax: 2 },
});
await client.wait().catch((error) => console.error('lost', error));
```

`client.wait()` resolves after `close()`, and rejects with the error that ended the connection: `ssh: disconnect, reason 11: "bye"` when the server's `SSH_MSG_DISCONNECT` arrives, at once and before the end of the socket, for every reason code, with the server's description quoted as Go's `%q` quotes it (Go's `disconnectMsg.Error`); `ssh: the server closed the connection` when the socket ends without one; and the socket's own error, such as `ECONNRESET` or `EPIPE`, when the socket fails. It is Go's `Conn.Wait`, which also gives the raw error.

A client keeps the Node process alive while it is open, as a `net.Socket` does. `client.unref()` lets the process exit while the client is idle, as Node's `ClientHttp2Session#unref` does, and `client.ref()` undoes it. A caller that holds a client for its whole life, such as a pool of HTTP connections over its channels, refs it while a request is in flight and unrefs it otherwise. A stream given to `Client.handshake` stays the caller's to unref.

## Run a server

`ServerConn.handshake(transport, config)` runs the server side of a connection on a stream that the caller accepted. It is Go's `NewServerConn` ([ADR 0011](./docs/adr/0011-the-package-has-a-server-as-go-and-rust-do.md)). The package opens no listener: `node:net` does. Ezz decided that the package has a server, and that its API takes Go's shape.

A failed handshake rejects `ServerConn.handshake` with its error as it is, with no prefix, as Go's `NewServerConn` returns it (`server.go`: `return nil, nil, nil, err`): the `ssh: handshake failed: ` of the client side is Go's `NewClientConn` only. A list of the key exchange with no name that the client offers too is an `AlgorithmNegotiationError`, with the server's names as `supportedAlgorithms`: `ssh: no common algorithm for host key; we offered: ["ecdsa-sha2-nistp256"], peer offered: ["ssh-ed25519"]`.

The auth callbacks of `ServerConfig` (`publicKey`, `password` and `keyboardInteractive`) take Go's contract (`server.go`: `PasswordCallback func(conn ConnMetadata, password []byte) (*Permissions, error)`). A callback returns, or resolves, to allow the attempt. It throws, or rejects, to refuse the attempt. The error that it throws is the entry of that attempt, and the handshake goes on: the client can try again with the same method or with another one. A callback that returns a boolean does not compile, because a `false` that the server ignores allows the login. A `publicKey` query without a signature (RFC 4252 §7) that the callback allows gets `SSH_MSG_USERAUTH_PK_OK` and adds no entry, as in Go (`server.go:846-852`). A signature that does not verify ends the handshake with `ssh: signature did not verify`, as Go's `NewServerConn` returns the error of `Verify` (`server.go:893-895`).

When the client closes the connection during the user authentication, `ServerConn.handshake` rejects with `ServerAuthError`, as Go's does (`server.go:709-713`). Its `errors` has the entry of each failed attempt, in order, and its message is Go's: `[ssh: no auth passed yet, wrong password]`. The server makes these entries itself, with Go's text:

| Attempt                                 | Entry                                                                                                                                                          |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`, which a client sends first      | `ssh: no auth passed yet`, Go's `ErrNoAuth` (`server.go:627`)                                                                                                  |
| A method with no callback in the config | `ssh: password auth not configured`, `ssh: keyboard-interactive auth not configured` or `ssh: publickey auth not configured` (`server.go:756`, `:772`, `:780`) |
| Another method, such as `hostbased`     | `ssh: unknown method "hostbased"` (`server.go:956`)                                                                                                            |

A client that closes the connection before its first auth request rejects the handshake with `ssh: the client closed the connection`.

```ts
import { readFile } from 'node:fs/promises';
import { type Socket, createServer } from 'node:net';

import { PrivateKey, PublicKey, ServerConn } from '@zukhruf/ssh';
import type { ServerSession } from '@zukhruf/ssh';

const hostKey = PrivateKey.parse(await readFile('host_ed25519'));
const { key: allowed } = PublicKey.parseAuthorizedKey(
  await readFile('test.pub', 'utf8'),
);

async function serve(session: ServerSession): Promise<void> {
  for await (const request of session.requests()) {
    if (request.type === 'pty-req') {
      request.accept();
    } else if (request.type === 'exec') {
      request.accept();
      session.stdout.end(`ran ${request.command}\n`);
      await session.exit(0);
      return;
    } else if ('reject' in request) {
      request.reject();
    }
  }
}

async function accept(socket: Socket): Promise<void> {
  await using conn = await ServerConn.handshake(socket, {
    hostKeys: [hostKey],
    publicKey: (user, key) => {
      if (user !== 'test' || !key.equals(allowed)) {
        throw new Error(`unknown public key for ${user}`);
      }
    },
  });
  for await (const channel of conn.channels()) {
    if (channel.type !== 'session') {
      channel.reject();
      continue;
    }
    serve(channel.accept()).catch(report);
  }
}

// A client that leaves rejects a promise here: it must not end the server.
function report(error: unknown): void {
  console.error(error);
}

createServer((socket) => {
  accept(socket).catch(report);
}).listen(2222);
```

A client can leave while the server still writes: it closes the channel, or the connection ends. A write that the client did not take then fails with `ssh: the channel is closed`, as Go's `Channel.Write` returns `io.EOF` (`reserve` in `ssh/common.go:711-729` of `golang.org/x/crypto` v0.59.0). When no write waits, the next write fails with it. This is true for `stdout` and `stderr` of a session, for an accepted channel, and for a channel of `forward()`. The failure destroys the stream, so each write after it gets Node's `ERR_STREAM_DESTROYED`. A write to an accepted channel or a channel of `forward()` that the client closed gets it too once the server read the stream to its end.

An accepted channel or a channel of `forward()` can still hold data that the server did not read when the client leaves. A write then fails at once and the stream drops that data; with no write, the data can still be read.

A client that stays and does not read is no failure: the write waits until the client reads.

`exit()` rejects with the error of a `stdout` or `stderr` that failed, because the client left or because the server destroyed the stream. It then sends no status, and closes the channel. When the client left and there was no output left to take, `exit()` resolves, also when the client left before the server accepted its command: no one is there to get the status, and sshd drops the status of a closed channel too (`session_close_by_pid` in OpenSSH's `session.c`, lines 2424-2436 of 10.5p1). `stdin` still gives all the data that the client sent before it left, and then ends.

`conn.requests()` gives the forwarding requests of the client, such as those of `ssh -R`. A request waits until the loop takes it, and then for its answer, which the host can also give after the loop went on or ended. The answers go out in the order of the requests (RFC 4254 §4), so a request with no answer holds back the answer to each later one, a keepalive too.

The end of the loop refuses each forward that still waits for the loop, and each later one. This is true for a `break`, for an error in the body, and for a `return()` before the first request. `ssh` then warns that the remote port forwarding failed, and with `ExitOnForwardFailure=yes` it exits with 255. So keep the loop running while the server allows forwards ([ADR 0017](./docs/adr/0017-the-end-of-the-loop-over-requests-refuses-each-forward-that-still-waits-for-it.md)).

A client can also send a global request that is no forwarding request, such as one of a vendor. The callback `globalRequest` of `ServerConfig` answers it, and `requests()` never gives it. As with the auth callbacks, a return allows and a throw refuses. What the callback returns is the data of the answer, and `new Uint8Array()` is a success with no data. Without the callback, the server refuses each such request. This host answers one name and refuses the rest:

```ts
import type { ServerConfig } from '@zukhruf/ssh';

const globalRequest: ServerConfig['globalRequest'] = (user, name) => {
  if (name !== 'version@example.com') {
    throw new Error(`${user} asked for ${name}`);
  }
  return new TextEncoder().encode('1.0');
};
```

- An error in the callback looks like a refusal to the client, and the server reports it nowhere. Catch and log in the callback what you want to see.
- When the client wants no reply, the callback runs, and the server drops its result.
- One call runs at a time, in the order of the requests. The server refuses a request that comes while 16 have no result yet, the running one included. It drops such a request when the client wants no reply. A callback that returns its data without a promise never meets this limit. A promise gives its result only later, also that of an `async` function that waits for nothing, so a client that sends more than 16 requests at once can meet the limit then. So leave out `async` when the callback waits for nothing.
- A call that takes long holds back the answer to each later request, a keepalive too, when its client waits for the reply. When the client wants no reply, it holds back the calls behind it, and so the answers of those calls and each answer after them. In both cases, a client that sends keepalives can end the connection.
- The calls still run after the client left. The server drops their results.

The server itself answers a request that leaves the host nothing to decide, and the callback does not get it:

- a keepalive, which is each name that starts with `keepalive@` or `keep-alive@`: each client has its own domain there. Any answer proves that the connection lives, and the server refuses it at once, as sshd does;
- `no-more-sessions@openssh.com`, which the server accepts, and then refuses each later session, as sshd does;
- `hostkeys-00@openssh.com`, which only a server sends, and which the server refuses.

[ADR 0018](./docs/adr/0018-a-callback-of-serverconfig-answers-a-global-request-that-is-no-forwarding-request.md) has the reasons.

An `error` event of `stdout`, `stderr`, an accepted channel or a channel of `forward()` does not end the server process when nothing listens for it. A promise that the package returns is the host's to handle, and Node ends the process at a rejection that nothing handles. `ServerConn.handshake` rejects when a client leaves before its login, as a port scan does, and `exit()` rejects when a client leaves before it took the output. So the example above gives each promise its `catch` at once. A `Promise.allSettled` after the loop is too late: the loop goes on while the connection is open.

## Bundle the package

A host can ship a bundle with no node_modules. ssh2 is CommonJS, so an ES module bundle gives it `require` and `__dirname`. Its optional native part `cpu-features` stays out of the bundle, and ssh2 runs without it:

```ts
import { build } from 'esbuild';

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  external: ['cpu-features'],
  banner: {
    js: "import { createRequire as nodeCreateRequire } from 'node:module'; const require = nodeCreateRequire(import.meta.url);",
  },
  define: { __dirname: 'import.meta.dirname' },
});
```

## Errors

Each class marks a different next step for the caller.

| Error                       | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `KeyError`                  | `@zukhruf/ssh/knownhosts`. The known hosts have no key for the host (`want` is empty), or only other keys (`want` lists them with file and line), under the policy of [Check the host key](#check-the-host-key). A person adds the key, or reports a possible attack. Go's `knownhosts.KeyError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `RevokedError`              | `@zukhruf/ssh/knownhosts`. The host key is on an `@revoked` line. `@zukhruf/ssh/config` throws it under `StrictHostKeyChecking` `yes`, `ask` and `accept-new`; under `no` it connects in the restricted mode of a changed key, as OpenSSH. `revoked` has its file and line. Go's `knownhosts.RevokedError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `AuthenticationError`       | The server refused every auth method. `attempted` lists the methods tried, and `allowed` the methods that the server still lists. The caller adds a key to the agent or to `authorized_keys`, or gives another password or other answers, and does not try again unchanged. SSH.NET's `SshAuthenticationException`; Go has no class.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ServerAuthError`           | `ServerConn.handshake`, when the client closed the connection during the user authentication. It extends `AggregateError`: `errors` has the entry of each failed attempt, in order, and the message lists their messages between brackets: `[ssh: no auth passed yet, wrong password]`. An entry is the error that an auth callback threw, or an error of the server, such as `ssh: password auth not configured` (see [Run a server](#run-a-server)). The caller logs it, or counts the failures of the user. Go's `ServerAuthError`.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AlgorithmNegotiationError` | A list of the key exchange has no name that both sides offer: the key exchange methods, the host key algorithms, or the ciphers, MACs or compressions of one direction. `what` names the list as Go does (`key exchange`, `host key`, `client to server cipher`, …, `server to client compression`), `supportedAlgorithms` has the names of this side and `requestedAlgorithms` the peer's: `ssh: handshake failed: ssh: no common algorithm for host key; we offered: ["ssh-ed25519"], peer offered: ["ecdsa-sha2-nistp256"]` from `Client.dial`. A rekey after the start that finds no common name ends the client, and `client.wait()` rejects with it without the prefix, as Go's `Conn.Wait`. `ServerConn.handshake` rejects with it without a prefix, with the server's names as `supportedAlgorithms`, as Go's `NewServerConn`. The caller changes `hostKeyAlgorithms` or the config of the peer. Go's `AlgorithmNegotiationError`. |
| `PassphraseMissingError`    | `PrivateKey.parse` got an encrypted key and no passphrase. `publicKey` is set when the file has it in clear. The caller asks for the passphrase or uses the agent. `@zukhruf/ssh/config` skips such an identity file, as OpenSSH does in batch mode. Go's `PassphraseMissingError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ExitError`                 | `run()`, `output()`, `combinedOutput()` and `wait()`, when the command exited with a status other than 0 (`exit.kind` is `'status'`, with `exitStatus`) or a signal ended it (`exit.kind` is `'signal'`, with `signal`, `coreDumped` and `errorMessage`). Go's `ExitError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `OpenChannelError`          | `client.dial()`, or a session's `run`, `output`, `start` or `shell`, when the server refuses the channel. `reason` is the RFC 4254 §5.1 name (or the number of another code), `description` the server's text. The caller changes the target, the server's config, or the path of a socket. Go's `OpenChannelError`. Through `@zukhruf/ssh/control` too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ExitMissingError`          | The same calls, when the channel closed with no `exit-status` and no `exit-signal`. The connection or the server ended the command, and the outcome is not known: do not run a command that is not idempotent again as if it failed. When a lost connection ended the channel, `cause` is the error that ended the connection. An `exit-signal` whose name is neither an RFC 4254 name nor a `name@domain` name also gives it. `start()` and `shell()` give it when the connection is lost before the server answered the command, with that `cause`: the server may have started it. Go's `ExitMissingError`.                                                                                                                                                                                                                                                                                                                             |
| The error of Node.js        | Every other failure of a dial, with its `code`: `ENOTFOUND`, `ECONNREFUSED`, `ETIMEDOUT`, `ECONNRESET`. A signal rejects with its reason, an `AbortError` by default. `connectTimeout` rejects with an `Error` whose message names the host, the port and the phase (the TCP connect, the banner exchange or the key exchange), and whose `cause` is a `DOMException` named `TimeoutError`. The caller treats the host as absent, or tries again later.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

A failure of the connection has no class of its own. Every error of `Client.dial`, `Client.handshake` or `OpenSshConfig#dial` that is not one of the classes above is a failure to connect, and each of them has the same next step. Every failure of the handshake, from the banner exchange to the end of the user authentication, reads Go's `ssh: handshake failed: ` before the text of its cause, as Go's `NewClientConn` wraps it (`fmt.Errorf("ssh: handshake failed: %w", err)`): `ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], the server allows [password]`. An error that the dial makes keeps its class and its fields, with the prefix on its message: an `AuthenticationError` or `AlgorithmNegotiationError`, the error of Node.js with its `code`, or ssh2's text, such as `ssh: handshake failed: Received malformed KEXINIT`. An error of a `hostKey`, `signers` or `respond` callback stays the caller's, unchanged: the dial rejects with a new error whose message has the prefix and whose `cause` is that error. For a `KeyError` or `RevokedError` of `KnownHosts`, the new error is of the same class, with the same `want` or `revoked`, so `instanceof` holds. A server's `SSH_MSG_DISCONNECT` before the user authentication ends reads `ssh: handshake failed: ssh: disconnect, reason 14: "no more methods"`, for every reason code. The TCP connect of `Client.dial` comes before the handshake, so its error is Node's as it is, as Go's `Dial` returns the error of `net.Dial`; a signal and `connectTimeout` reject as the row above says. The package does not give ssh2's `level` field as its API.

A connection that is lost after the start ends each open channel with an error whose `cause` is the error that ended the connection, and `client.wait()` rejects with it. A connection that is lost before the server answered the command of a session rejects `start()` or `shell()` with `ExitMissingError`, whose `cause` is that error too. `OpenSshConfig#dial` rejects a `ProxyCommand` route under `ProxyUseFdpass yes` before it runs the command (Node.js cannot receive a file descriptor), and a `ProxyCommand` with a token that OpenSSH does not know. A `ProxyCommand` that exits before the handshake ends rejects the dial with the error that ssh2 gives for a transport that closed. Through `@zukhruf/ssh/control`, an open that the master's connection refuses rejects with the same `OpenChannelError` as on the `Client`. A dial stream whose master died or was disposed fails with `ssh: the control master closed the connection`, and a session then rejects with `ExitMissingError` whose `cause` is that error, or the error that ended the master's connection. A `ControlClient` with no master at its path rejects with the error of `node:net`, such as `ENOENT` or `ECONNREFUSED`. A failed `ssh -G` rejects `OpenSshConfig.resolve` with an `Error` whose message is the standard error of `ssh` and whose `cause` is the `ExitError` of `@zukhruf/process`, with the exit code in `cause.end.exitCode`. A loop of jump hosts rejects with `jumphost loop via <host>`, as OpenSSH words it.

A failure that no caller waits for is a process warning, in the shape of [root ADR 0010](../../docs/adr/0010-a-package-warning-names-its-type-code-and-subject-and-keeps-the-failure-as-its-cause.md). A `'warning'` listener reads its type as `name`, its `code`, and its subject in `detail`, one `<term>: <value>` line each. Its `cause` is the failure, and its message ends with the failure's message. `--disable-warning=<code or type>` stops the print. `SharedConnectionWarning` is a class that `@zukhruf/ssh/config` exports, so a listener can test `warning instanceof` the class ([root ADR 0011](../../docs/adr/0011-a-package-warning-is-an-instance-of-its-own-class-which-the-package-exports.md)). With two installed copies of the package, `instanceof` fails across the copies, so compare `code`.

| Warning                   | Code                                            | Detail                                  | When                                                                                                                                                       |
| ------------------------- | ----------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SharedConnectionWarning` | `ZUKHRUF_SSH_SHARED_CONNECTION_ELECTION_FAILED` | `socket: <path>`, or `ControlPath none` | The connection under a ref'd shared connection was lost, in any role, and its election fails while no channel waits for it. The next channel elects again. |

## What the package does not do

- **No helper process carries a connection.** A ProxyCommand of the user's config is the one process that the package runs for the life of a connection ([ADR 0002](./docs/adr/0002-the-connection-runs-in-the-node-process-and-no-helper-process-carries-it.md), [ADR 0010](./docs/adr/0010-a-proxycommand-runs-as-the-transport-of-the-connection.md)). A ProxyCommand that ignores the end of its stdin can outlive its owner, as it can for OpenSSH.
- **It never prompts.** No password, passphrase or host key question. A caller can give a password or a keyboard-interactive callback in `ClientConfig.auth`; `@zukhruf/ssh/config` never adds them.
- **No SFTP.** Go and Rust give it in a separate package (`github.com/pkg/sftp`, russh-sftp). It is a subsystem protocol with its own draft.
- **No forwarder class for `ssh -L` or `ssh -D`.** The caller composes `node:net` and `client.dial` ([ADR 0009](./docs/adr/0009-the-caller-forwards-a-local-port-with-node-net-and-client-dial.md)). A SOCKS server for `-D` is the same composition, as in Go and Rust.
- **No certificates.** ssh2 1.17.0 has no `*-cert-v01@openssh.com` algorithm, so `@cert-authority` host keys and certificate user keys do not work ([ADR 0003](./docs/adr/0003-ssh2-speaks-the-protocol.md)).
- **No security keys and no ML-DSA keys.** ssh2 1.17.0 cannot parse `sk-ssh-ed25519@openssh.com`, `sk-ecdsa-sha2-nistp256@openssh.com` or `ssh-mldsa*` keys, so they work neither as identity files nor through the agent. `@zukhruf/ssh/config` skips such an identity file, and `AgentClient#list` leaves such a key out.
- **No post-quantum key exchange.** ssh2's best is `curve25519-sha256`. OpenSSH 10.0 made `mlkem768x25519-sha256` its default ([ADR 0003](./docs/adr/0003-ssh2-speaks-the-protocol.md)).
- **No parser of `ssh_config`.** OpenSSH resolves the config through `ssh -G` ([ADR 0004](./docs/adr/0004-openssh-resolves-the-config-through-ssh-g.md)).
- **No `KnownHostsCommand`, `VerifyHostKeyDNS`, `CheckHostIP` or `UpdateHostKeys`.** Without them, the client trusts only the known hosts files: it accepts fewer keys, never more ([ADR 0004](./docs/adr/0004-openssh-resolves-the-config-through-ssh-g.md)).
- **No keepalive and no timeout of its own** ([ADR 0007](./docs/adr/0007-keepalive-and-timeouts-come-only-from-the-resolved-config.md)).
- **No agent server.** Go's `agent.NewKeyring` and `agent.ServeAgent` hold private keys in the program's memory, which an agent such as `ssh-agent`, 1Password or Secretive exists to avoid. The package is a client of such an agent.
- **No X11 forwarding and no GSSAPI.** Node has no display server, and ssh2 has no GSSAPI.

## The same concepts in other systems

| Concept                           | Other systems                                                                                                                                                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A client and its dial             | Go: `ssh.Dial(network, addr, *ClientConfig)`. Rust russh: `client::connect`. .NET SSH.NET: `SshClient`, `ConnectionInfo`. Podman: `ssh.Dial(*ConnectionDialOptions, mode)` of `containers/common/pkg/ssh`. OpenSSH: `ssh`.                                                                             |
| A handshake on a stream           | Go: `ssh.NewClientConn(conn, addr, config)`. russh: `connect_stream` (`client/mod.rs`). SSH.NET: none.                                                                                                                                                                                                 |
| A session                         | Go: `Session` with `Run`, `Start`, `Wait`, `Output`, `Setenv`, `RequestPty`, `WindowChange`, `Signal`, `Shell` (`session.go:167-357`). russh: `channel_open_session`. SSH.NET: `RunCommand`, `CreateCommand`, `SshCommand`. OpenSSH: `ssh host command`.                                               |
| A dial to a socket or port        | Go: `Client.Dial("unix" \| "tcp", addr)` (`tcpip.go:380-461`). russh: `channel_open_direct_streamlocal`, `channel_open_direct_tcpip`. Podman: `DialNet(client, "unix", url)`. SSH.NET: no streamlocal (#238). OpenSSH: `ssh -W`, `direct-streamlocal@openssh.com` (`PROTOCOL` §2.4).                   |
| A local forward                   | Go and russh: none; the caller listens and dials. SSH.NET: `ForwardedPortLocal`. OpenSSH: `ssh -L`.                                                                                                                                                                                                    |
| A remote listener                 | Go: `Client.Listen`, `ListenTCP`, `ListenUnix` (`tcpip.go:29`, `:116`, `streamlocal.go:34`). russh: `tcpip_forward`, `streamlocal_forward`. SSH.NET: `ForwardedPortRemote`. OpenSSH: `ssh -R`.                                                                                                         |
| A jump host                       | Go: `NewClientConn` over `Client.Dial`. russh: `connect_stream`. VS Code: an `ssh -J … -W` child (`sshProxyJump.ts:107-114`). SSH.NET: none (#481, #530). OpenSSH: `ProxyJump`, an `ssh -W` child.                                                                                                     |
| Known hosts                       | Go: `ssh/knownhosts` with `KeyError` and `RevokedError`. Podman: skeema/knownhosts, which orders the host key algorithms (golang/go#29286). russh: known_hosts in its keys module. SSH.NET: only the `HostKeyReceived` event. OpenSSH: sshd(8), SSH_KNOWN_HOSTS FILE FORMAT.                           |
| The config through `ssh -G`       | VS Code: `execFile('ssh', ['-G', '--', host])` and `parseSSHGOutput` (`sshRemoteAgentHostService.ts:1397`). distant: "Tries ssh -G first". zed, `gh codespace`, coder, the Buildkite agent, trzsz-ssh, nh. Go, russh and SSH.NET: none.                                                                |
| One connection for many processes | Go, russh and SSH.NET: none. OpenSSH: `ControlMaster`, `ControlPath`, `ssh -S`, with `PROTOCOL.mux`, which passes file descriptors.                                                                                                                                                                    |
| An agent client                   | Go: `agent.NewClient(conn)`, `agent.ForwardToRemote`, `agent.RequestAgentForwarding` (`agent/forward.go:19-58`). russh: an agent client in its keys module. SSH.NET: none. OpenSSH: `ssh-add`, `ForwardAgent`.                                                                                         |
| A server                          | Go: `ssh.NewServerConn` (`server.go:356`). russh: its `server` module. SSH.NET: none. OpenSSH: `sshd`.                                                                                                                                                                                                 |
| SSH in the owner's process        | Podman's remote client: one connection in its process, the engine socket dialed for each HTTP connection (`pkg/bindings/connection.go`), `dial-stdio` on a session when the server refuses (`connection_stdio.go`). docker-modem: ssh2 with `dial-stdio` for each request. docker/cli: an `ssh` child. |

## What each call does underneath

The RFC sections are of RFC 4252 (authentication), RFC 4253 (transport) and RFC 4254 (connection). The ssh2 calls are of ssh2 1.17.0.

| Call                                           | On the wire                                                                                                                                                                                                                                                                                                                                                                | ssh2                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OpenSshConfig.resolve()`                      | Nothing. `ssh -G <flags> -- <destination>` prints the settings and exits                                                                                                                                                                                                                                                                                                   | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `OpenSshConfig#dial()`, `proxy-command`        | The handshake over the pipes of `spawn(SHELL or /bin/sh, ['-c', 'exec <command with %h %k %n %p %r %% expanded>'], { env: environment, stdio: ['pipe', 'pipe', 'inherit'] })`; `SIGHUP` when the client ends its side; `close()` closes each client of a jump chain                                                                                                        | `Client.handshake(transport, …)`                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Client.dial(address, config)`                 | A TCP connect, the version exchange, the key exchange (RFC 4253 §7), the authentication (RFC 4252)                                                                                                                                                                                                                                                                         | `net.connect`, then `new Client().connect({ sock, username, hostVerifier, algorithms: { serverHostKey }, authHandler, readyTimeout: 0, strictVendor: false })`                                                                                                                                                                                                                                                                                                         |
| `Client.handshake(transport, …)`               | The same, on the given stream                                                                                                                                                                                                                                                                                                                                              | `connect({ sock: transport, … })`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `hostKey`                                      | Gets the host key of the key exchange reply                                                                                                                                                                                                                                                                                                                                | `hostVerifier(key, verify)`                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| auth `publickey`                               | `SSH_MSG_USERAUTH_REQUEST` `publickey`, a query, then a signature (RFC 4252 §7)                                                                                                                                                                                                                                                                                            | `authHandler` → `{ type: 'agent', agent }`, with an ssh2 `BaseAgent` that serves the signers                                                                                                                                                                                                                                                                                                                                                                           |
| auth `password`, `keyboard-interactive`        | `password` (RFC 4252 §8); `keyboard-interactive` (RFC 4256). ssh2 answers an info request with no prompt itself, with no answer, so `respond` gets only rounds that have prompts. A rejected `respond`, or an answer count that is not the prompt count, fails the dial. Go then tries the next method; ssh2 cannot leave a `keyboard-interactive` exchange before it ends | `authHandler` → `{ type: 'password' }`, `{ type: 'keyboard-interactive', prompt }`                                                                                                                                                                                                                                                                                                                                                                                     |
| `connectTimeout`                               | Nothing; a timer on the clock until the key exchange ends                                                                                                                                                                                                                                                                                                                  | Ends at the `handshake` event (`client.js:323`)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `keepalive`                                    | `SSH_MSG_GLOBAL_REQUEST` `keepalive@openssh.com`, reply wanted, only after an interval with no data from the server, as OpenSSH's `ServerAliveInterval`. Any data from the server resets the count of requests with no answer; above `countMax` the connection ends. The timer runs on the clock of the config                                                             | `_protocol.ping()` and a placeholder on `_callbacks`, in `src/ssh2-keepalive-request.ts`; the timing is `src/server-alive-check.ts`                                                                                                                                                                                                                                                                                                                                    |
| `client.dial('tcp', 'host:port')`              | `SSH_MSG_CHANNEL_OPEN` `direct-tcpip` (RFC 4254 §7.2), originator `0.0.0.0` port 0, as Go's `Client.Dial`                                                                                                                                                                                                                                                                  | `forwardOut('0.0.0.0', 0, host, port)` (`client.js:1398`)                                                                                                                                                                                                                                                                                                                                                                                                              |
| `client.dial('unix', path)`                    | `SSH_MSG_CHANNEL_OPEN` `direct-streamlocal@openssh.com` (OpenSSH `PROTOCOL` §2.4)                                                                                                                                                                                                                                                                                          | `openssh_forwardOutStreamLocal(path)` (`client.js:1533`)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `client.listen('tcp', …)`                      | `tcpip-forward` (RFC 4254 §7.1); each connection is a `forwarded-tcpip` channel                                                                                                                                                                                                                                                                                            | `forwardIn(host, port)` (`client.js:1333`), event `tcp connection`                                                                                                                                                                                                                                                                                                                                                                                                     |
| `client.listen('unix', …)`                     | `streamlocal-forward@openssh.com`; each connection is a `forwarded-streamlocal@openssh.com` channel                                                                                                                                                                                                                                                                        | `openssh_forwardInStreamLocal(path)` (`client.js:1457`), event `unix connection`                                                                                                                                                                                                                                                                                                                                                                                       |
| `listener.close()`                             | `cancel-tcpip-forward`, `cancel-streamlocal-forward@openssh.com`                                                                                                                                                                                                                                                                                                           | `unforwardIn`, `openssh_unforwardInStreamLocal`                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `session.start(command)`                       | A `session` channel (RFC 4254 §6.1), then `auth-agent-req@openssh.com` when `agentForwarding` is set (no reply wanted), each `env` (§6.4, no reply wanted), `pty-req` (§6.2, reply wanted), `exec` (§6.5). OpenSSH sends `auth-agent-req@openssh.com`, `pty-req`, each `env`, then `exec`                                                                                  | `exec(command, { env, pty })` (`client.js:1192-1247`)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `session.shell()`                              | The same, with `shell` (§6.5)                                                                                                                                                                                                                                                                                                                                              | `shell(window, { env })` (`client.js:1249-1308`), with `window` `false` when no pty was asked for: ssh2 asks for a pty otherwise (`client.js:1290-1291`)                                                                                                                                                                                                                                                                                                               |
| `sessionEnv`                                   | Each `env` (§6.4), no reply wanted, as the first requests of each session, before the variables of `setenv`                                                                                                                                                                                                                                                                | The `env` object of `exec` and `shell`; `reqEnv` sends it at once with no reply wanted (`client.js:1863-1891`)                                                                                                                                                                                                                                                                                                                                                         |
| `session.stdin.end()`, a stream's `end()`      | `SSH_MSG_CHANNEL_EOF` (RFC 4254 §5.3)                                                                                                                                                                                                                                                                                                                                      | `channel.end()`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `session.stderr`                               | `SSH_MSG_CHANNEL_EXTENDED_DATA`, type 1 (§5.2)                                                                                                                                                                                                                                                                                                                             | `channel.stderr`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `session.windowChange()`                       | `window-change` (§6.7)                                                                                                                                                                                                                                                                                                                                                     | `channel.setWindow(rows, columns, height, width)` (`Channel.js:221`)                                                                                                                                                                                                                                                                                                                                                                                                   |
| `session.signal()`                             | `signal` (§6.9)                                                                                                                                                                                                                                                                                                                                                            | `channel.signal(name)` (`Channel.js:237`)                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session.wait()`                               | `exit-status` or `exit-signal` (§6.10), then `SSH_MSG_CHANNEL_CLOSE`                                                                                                                                                                                                                                                                                                       | the `exit` event, then the `close` event of the channel                                                                                                                                                                                                                                                                                                                                                                                                                |
| `session.close()`, a stream's `destroy()`      | `SSH_MSG_CHANNEL_CLOSE` (§5.3)                                                                                                                                                                                                                                                                                                                                             | `channel.close()` (`Channel.js:207`)                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `agentForwarding`                              | Each session sends `auth-agent-req@openssh.com` first, with no reply wanted, as OpenSSH's `ForwardAgent yes`. The server opens `auth-agent@openssh.com` channels; each one is joined to a new connection to the agent                                                                                                                                                      | `agent` with `getStream`, given to `connect` (`client.js:219-224`, `:1995-2006`), and no `agentForward`: ssh2 would send the request with a reply wanted, and only on the first session of a client (`client.js:1794-1823`). The package sends the request on each session through ssh2's internals (`_chanMgr`, `_protocol.openssh_agentForward`, `_agentFwdEnabled`; `src/ssh2-agent-forwarding.ts`)                                                                 |
| `client.unref()`, `client.ref()`               | Nothing                                                                                                                                                                                                                                                                                                                                                                    | `unref()`/`ref()` of the socket that the package opened, of a ProxyCommand's child and pipes, of each jump client, and of the keepalive timer on the clock                                                                                                                                                                                                                                                                                                             |
| `client.close()`                               | `SSH_MSG_DISCONNECT`, then the transport closes                                                                                                                                                                                                                                                                                                                            | `end()` (`client.js:1179`)                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| The owner process dies                         | Nothing more: the kernel closes the TCP connection, and the server closes each channel (`src/owner-death.test.ts`)                                                                                                                                                                                                                                                         | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| The server's `SSH_MSG_DISCONNECT`              | Nothing more: the client ends with Go's text, `ssh: disconnect, reason <code>: "<description>"`, for every reason code, and closes the transport at once, without waiting for the server's FIN, as OpenSSH exits; during the handshake the start rejects with `ssh: handshake failed: ` and that text                                                                      | A wrapper of `_protocol._handlers.DISCONNECT` that runs before the one of ssh2 (`client.js:333-345`), in `src/ssh2-disconnect.ts`                                                                                                                                                                                                                                                                                                                                      |
| A list of the key exchange with no common name | Nothing more: ssh2 sends `SSH_MSG_DISCONNECT` `KEY_EXCHANGE_FAILED`, and the start rejects with Go's `AlgorithmNegotiationError`, `ssh: no common algorithm for <list>; we offered: [...], peer offered: [...]`; at a rekey, `client.wait()` rejects with it; on `ServerConn.handshake`, with the server's names as ours                                                   | ssh2 gives only a text of its own per list (`kex.js:263-487`). The package reads each KEXINIT of the peer, first or rekey, as it passes `_protocol._packetRW.read`, whose reader ssh2 replaces at the end of each key exchange (`kex.js:980`), so the package watches the property; this side's names come from `_protocol._offer`, and it maps the text in a wrapper of `_protocol._onError` that runs before the one of ssh2, in `src/ssh2-algorithm-negotiation.ts` |
| `AgentClient`                                  | The agent protocol over the caller's socket (draft-ietf-sshm-ssh-agent)                                                                                                                                                                                                                                                                                                    | None: the package speaks the whole protocol. ssh2's `AgentProtocol` (`agent.js:509`) parses only the answers to `list` and `sign`, so it cannot share a socket with `add`, `remove` and `lock`                                                                                                                                                                                                                                                                         |
| `ControlMaster.listen(client, path)`           | Nothing; a `node:net` server on the Unix socket. Each connection to it carries one request with the pid of the client's process, one reply, then frames of one channel. A request with no pid is refused                                                                                                                                                                   | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `controlClient.dial()`, `.newSession()`        | The master opens the channel on its own connection, as `client.dial()` or `client.newSession()` would                                                                                                                                                                                                                                                                      | The calls of the master's `Client`                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A `ControlClient` process dies                 | Nothing more: the kernel closes its Unix connections, and the master closes each of their channels                                                                                                                                                                                                                                                                         | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `config.share()`                               | `ssh -G` (already done by `resolve`), then a connect to the Unix socket of ControlPath; with no master there, the connection of `dial()` and a `node:net` server linked to the socket                                                                                                                                                                                      |
| `KnownHosts`                                   | Nothing                                                                                                                                                                                                                                                                                                                                                                    | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ServerConn.handshake()`                       | The server side of RFC 4253 and RFC 4252. Each `authentication` event runs the callback of its method, and a callback that throws answers `SSH_MSG_USERAUTH_FAILURE` with the methods of the config (`context.reject`). The close of the transport after the first `authentication` event rejects with `ServerAuthError`                                                   | `new Server({ hostKeys }).injectSocket(transport)` (`server.js:217`, `:361`)                                                                                                                                                                                                                                                                                                                                                                                           |
| `serverConn.requests()`, `globalRequest`       | Each `SSH_MSG_GLOBAL_REQUEST` of a logged-in client, and `SSH_MSG_REQUEST_SUCCESS` or `SSH_MSG_REQUEST_FAILURE` in the order of the requests (RFC 4254 §4)                                                                                                                                                                                                                 | The package's own `GLOBAL_REQUEST` handler in `_protocol._handlers`, in `src/ssh2-server-channel.ts`: ssh2's gives only the forwarding requests (`server.js:1146-1203`)                                                                                                                                                                                                                                                                                                |
| `serverConn.forward()`                         | `SSH_MSG_CHANNEL_OPEN` `forwarded-tcpip` or `forwarded-streamlocal@openssh.com`                                                                                                                                                                                                                                                                                            | `forwardOut`, `openssh_forwardOutStreamLocal` of the server's client (`server.js:1295`, `:1301`)                                                                                                                                                                                                                                                                                                                                                                       |

## API

```ts
// @zukhruf/ssh

import type { Duplex, Readable, Writable } from 'node:stream';

import type { Clock } from '@zukhruf/async';

/** One SSH connection and its channels. Go's ssh.Client. */
export class Client implements AsyncDisposable {
  /** Opens a TCP connection to `address` (host:port) with node:net, and runs the handshake on it. Go's ssh.Dial. */
  static dial(
    address: string,
    config: ClientConfig,
    options?: { readonly family?: 4 | 6; readonly signal?: AbortSignal },
  ): Promise<Client>;
  /** Runs the handshake on a stream that the caller opened: a channel of a jump host, the pipes of a ProxyCommand. The stream stays the caller's: ref() and unref() leave it as it is. Go's ssh.NewClientConn with ssh.NewClient. */
  static handshake(
    transport: Duplex,
    address: string,
    config: ClientConfig,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Client>;
  readonly user: string;
  /** The version line of the server, such as SSH-2.0-OpenSSH_10.3. Go's ServerVersion. */
  readonly serverVersion: string;
  /** 'tcp': a direct-tcpip channel to host:port. 'unix': a direct-streamlocal@openssh.com channel to a socket path. Go's Client.Dial. */
  dial(
    network: 'tcp' | 'unix',
    address: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Duplex>;
  /** tcpip-forward. Each connection comes to connectionListener with its origin, host:port of the peer. Go's Client.Listen. */
  listen(
    network: 'tcp',
    address: string,
    connectionListener: (stream: Duplex, origin: string) => void,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RemoteListener>;
  /** streamlocal-forward@openssh.com. A forwarded-streamlocal@openssh.com channel carries no origin. Go's Client.ListenUnix. */
  listen(
    network: 'unix',
    path: string,
    connectionListener: (stream: Duplex) => void,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RemoteListener>;
  /** A session. Its channel opens at start(), run(), output(), combinedOutput() or shell(). Go's Client.NewSession. */
  newSession(): Session;
  /** Resolves after close(). Rejects with the error that ended the connection. Go's Conn.Wait. */
  wait(): Promise<void>;
  /** The client no longer keeps the Node process alive: its socket, the child and pipes of a ProxyCommand, its keepalive timer and each jump client. Node's ClientHttp2Session#unref. */
  unref(): void;
  /** Undoes unref(). A new client is ref'd, as a net.Socket is. */
  ref(): void;
  /** Sends SSH_MSG_DISCONNECT and closes the transport, then the clients of its jump hosts. It sends SIGHUP to its ProxyCommand and does not wait for it, as OpenSSH. A later call waits for the same close. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Go's ssh.ClientConfig. */
export interface ClientConfig {
  readonly user: string;
  /** Tried in order. Go's ClientConfig.Auth. */
  readonly auth: readonly AuthMethod[];
  /** Throws to refuse the key. Required: no default trusts a key. Go's HostKeyCallback. */
  readonly hostKey: HostKeyCallback;
  /** The host key algorithms to offer, in order. Default: each one that the package supports. Go's HostKeyAlgorithms. */
  readonly hostKeyAlgorithms?: readonly string[];
  readonly clock: Clock;
  /** OpenSSH's ConnectTimeout, in ms: the TCP connect, the banner exchange and the key exchange. Default: no limit. */
  readonly connectTimeout?: number;
  /** OpenSSH's ServerAliveInterval (ms) and ServerAliveCountMax. Default: no keepalive. */
  readonly keepalive?: {
    readonly interval: number;
    readonly countMax: number;
  };
  /** When set, every session asks for agent forwarding (auth-agent-req@openssh.com) before its command, as OpenSSH's ForwardAgent yes, and each auth-agent@openssh.com channel gets a new connection from this function. In the root import path, because the protocol library takes the agent when it connects. Go's agent.ForwardToRemote with agent.RequestAgentForwarding. */
  readonly agentForwarding?: () => Promise<Duplex>;
  /** The env requests that each new session sends before its first other request, with no reply wanted. OpenSshConfig#dial fills it from SetEnv, and from the variables of the caller's environment that SendEnv names. OpenSSH's SetEnv and SendEnv. */
  readonly sessionEnv?: Readonly<Record<string, string>>;
}

export type HostKeyCallback = (
  hostname: string,
  port: number,
  key: PublicKey,
) => void | Promise<void>;

/** Go's ssh.AuthMethod: PublicKeysCallback, Password, KeyboardInteractive. */
export type AuthMethod =
  | {
      readonly type: 'publickey';
      readonly signers: () => Promise<readonly Signer[]>;
    }
  | { readonly type: 'password'; readonly password: string }
  | {
      readonly type: 'keyboard-interactive';
      /** Called once for each info request that has prompts; gives one answer for each prompt. A rejection, or another count of answers, fails the dial. Go's KeyboardInteractiveChallenge. */
      readonly respond: (
        prompts: readonly Prompt[],
      ) => Promise<readonly string[]>;
    };

/** RFC 4256 §3.2. */
export interface Prompt {
  readonly prompt: string;
  readonly echo: boolean;
}

/** A private key that signs: a parsed key, or a key of the agent. Go's ssh.Signer. */
export interface Signer {
  readonly publicKey: PublicKey;
  sign(data: Uint8Array, algorithm?: string): Promise<Uint8Array>;
}

/** Go's ssh.PublicKey. */
export class PublicKey {
  /** The wire form, RFC 4253 §6.6. Go's ParsePublicKey. */
  static parse(wire: Uint8Array): PublicKey;
  /** A line of authorized_keys or of a .pub file. Go's ParseAuthorizedKey. */
  static parseAuthorizedKey(line: string): {
    readonly key: PublicKey;
    readonly comment: string;
    readonly options: readonly string[];
  };
  /** Such as ssh-ed25519. */
  readonly type: string;
  /** Go's Marshal. */
  readonly wire: Uint8Array;
  /** SHA256:<base64>, as ssh-keygen -l prints it. Go's FingerprintSHA256. */
  fingerprint(): string;
  equals(other: PublicKey): boolean;
  /** <type> <base64>, as a line of authorized_keys. Go's MarshalAuthorizedKey. */
  toString(): string;
}

/** Go's ParsePrivateKey and ParsePrivateKeyWithPassphrase. */
export class PrivateKey implements Signer {
  /** An OpenSSH key, or a PKCS#1, PKCS#8 or SEC1 PEM key. Throws PassphraseMissingError for an encrypted key with no passphrase. */
  static parse(data: Uint8Array, passphrase?: string): PrivateKey;
  readonly publicKey: PublicKey;
  sign(data: Uint8Array, algorithm?: string): Promise<Uint8Array>;
}

/** One command or shell on the remote host. Go's ssh.Session. */
export class Session implements AsyncDisposable {
  /** Its end sends SSH_MSG_CHANNEL_EOF. A write that the closed channel did not take fails it with `ssh: the channel is closed`, as EPIPE. */
  readonly stdin: Writable;
  readonly stdout: Readable;
  /** SSH_MSG_CHANNEL_EXTENDED_DATA, type 1. */
  readonly stderr: Readable;
  /** An env request, sent at start after the variables of ClientConfig.sessionEnv, with no reply wanted, as ssh2 and OpenSSH send it: a server that refuses the variable ignores it. Go's Setenv wants a reply and returns an error on a refusal. */
  setenv(name: string, value: string): void;
  /** Sent at start. A refusal rejects start() or shell(). Go's RequestPty. */
  requestPty(term: string, size: WindowSize, modes?: TerminalModes): void;
  /** Resolves when the server accepted the command. Go's Start. */
  start(command: string): Promise<void>;
  /** A login shell. Go's Shell. */
  shell(): Promise<void>;
  /** Resolves at exit status 0. Rejects with ExitError or ExitMissingError. Go's Wait. */
  wait(): Promise<void>;
  /** start(), then wait(). Go's Run. */
  run(command: string): Promise<void>;
  /** run(), and stdout. Go's Output. */
  output(command: string): Promise<Buffer>;
  /** run(), and stdout and stderr in the order they came. Go's CombinedOutput. */
  combinedOutput(command: string): Promise<Buffer>;
  /** Go's WindowChange. */
  windowChange(size: WindowSize): Promise<void>;
  /** Go's Signal. */
  signal(name: SignalName): Promise<void>;
  /** SSH_MSG_CHANNEL_CLOSE. sshd does not end a command without a pty on a close. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface WindowSize {
  readonly rows: number;
  readonly columns: number;
  readonly width?: number;
  readonly height?: number;
}

/** The terminal modes of RFC 4254 §8 by name, such as { ECHO: 0, ISIG: 1 }. */
export type TerminalModes = Readonly<Record<string, number>>;

/** RFC 4254 §6.10, with no SIG. Its declaration reads the list signalNames, which is exported as a type only. */
export type SignalName =
  | 'ABRT'
  | 'ALRM'
  | 'FPE'
  | 'HUP'
  | 'ILL'
  | 'INT'
  | 'KILL'
  | 'PIPE'
  | 'QUIT'
  | 'SEGV'
  | 'TERM'
  | 'USR1'
  | 'USR2';

/** A socket that the server listens on for the client. */
export class RemoteListener implements AsyncDisposable {
  readonly network: 'tcp' | 'unix';
  /** For port 0, the port that the server chose. */
  readonly address: string;
  /** cancel-tcpip-forward or cancel-streamlocal-forward@openssh.com. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** How the command of a session ended: exit-status or exit-signal, RFC 4254 §6.10. */
export type Exit =
  | { readonly kind: 'status'; readonly exitStatus: number }
  | {
      readonly kind: 'signal';
      /** sshd sends SIG@openssh.com for a signal outside RFC 4254's list (session.c, sig2name). */
      readonly signal: SignalName | `${string}@${string}`;
      readonly coreDumped: boolean;
      readonly errorMessage: string;
    };

/** Go's ExitError. */
export class ExitError extends Error {
  readonly exit: Exit;
}

export class ExitMissingError extends Error {}

/** RFC 4254 §5.1 names; a number for another code. */
export type RejectionReason =
  | 'administratively-prohibited'
  | 'connect-failed'
  | 'unknown-channel-type'
  | 'resource-shortage'
  | number;

/** The server refused a channel open: client.dial(), or the channel of a session. Go's ssh.OpenChannelError. */
export class OpenChannelError extends Error {
  readonly reason: RejectionReason;
  /** The server's text. */
  readonly description: string;
}

export class AlgorithmNegotiationError extends Error {
  /** The list, as Go names it: `key exchange`, `host key`, `client to server cipher`, … */
  readonly what: string;
  /** The names of this side: the client's for a Client, the server's for a ServerConn. */
  readonly supportedAlgorithms: readonly string[];
  /** The names of the peer. */
  readonly requestedAlgorithms: readonly string[];
}

export class AuthenticationError extends Error {
  readonly attempted: readonly string[];
  readonly allowed: readonly string[];
}

export class PassphraseMissingError extends Error {
  readonly publicKey: PublicKey | undefined;
}

/** Go's ssh.ServerConfig. No clock: the server waits on no timer, and the signal of ServerConn.handshake bounds a slow handshake. Each auth callback returns to allow the attempt and throws to refuse it; the error that it throws is the entry of that attempt in ServerAuthError. */
export interface ServerConfig {
  readonly hostKeys: readonly PrivateKey[];
  /** Go's PublicKeyCallback. A query of the client without a signature (RFC 4252 §7) that the callback allows gets SSH_MSG_USERAUTH_PK_OK. */
  readonly publicKey?: (user: string, key: PublicKey) => void | Promise<void>;
  /** Go's PasswordCallback. */
  readonly password?: (user: string, password: string) => void | Promise<void>;
  /** Go's KeyboardInteractiveCallback. */
  readonly keyboardInteractive?: (
    user: string,
    ask: (prompts: readonly Prompt[]) => Promise<readonly string[]>,
  ) => void | Promise<void>;
  /** Answers a global request (RFC 4254 §4) that is no forwarding request and that the server does not answer itself, such as one of a vendor. What it returns is the data of SSH_MSG_REQUEST_SUCCESS; what it throws refuses the request. Without it, the server refuses each such request. */
  readonly globalRequest?: (
    user: string,
    name: string,
    payload: Uint8Array,
  ) => Uint8Array | Promise<Uint8Array>;
}

/** The client closed the connection during the user authentication. `errors` has the error of each failed attempt, in order. Go's ssh.ServerAuthError. */
export class ServerAuthError extends AggregateError {
  constructor(errors: readonly unknown[]);
}

/** The server side of one connection, after its handshake. Go's ssh.ServerConn. */
export class ServerConn implements AsyncDisposable {
  /** Go's ssh.NewServerConn. */
  static handshake(
    transport: Duplex,
    config: ServerConfig,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ServerConn>;
  readonly user: string;
  readonly clientVersion: string;
  /** Go's <-chan NewChannel. */
  channels(): AsyncIterable<IncomingChannel>;
  /** Go's <-chan *Request, for the forwarding requests. The end of the loop refuses each request that still waits for the loop, and each later one, as Go's DiscardRequests does for a host that starts it. */
  requests(): AsyncIterable<GlobalRequest>;
  /** forwarded-tcpip, for a tcpip-forward that the server accepted: address is the listened address, origin host:port of the peer. */
  forward(network: 'tcp', address: string, origin: string): Promise<Duplex>;
  /** forwarded-streamlocal@openssh.com, for a streamlocal-forward that the server accepted. It carries no origin. */
  forward(network: 'unix', path: string): Promise<Duplex>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export type IncomingChannel =
  | { readonly type: 'session'; accept(): ServerSession; reject(): void }
  | {
      readonly type: 'direct-tcpip';
      readonly address: string;
      readonly origin: string;
      accept(): Duplex;
      reject(): void;
    }
  | {
      readonly type: 'direct-streamlocal@openssh.com';
      readonly path: string;
      accept(): Duplex;
      reject(): void;
    };

/** A forwarding request. Each other global request goes to `globalRequest` of ServerConfig. */
export type GlobalRequest =
  | {
      readonly type: 'tcpip-forward';
      readonly address: string;
      /** port: the port that the server bound, when the address asked for port 0 (RFC 4254 §7.1). */
      accept(port?: number): void;
      reject(): void;
    }
  | {
      readonly type: 'cancel-tcpip-forward';
      readonly address: string;
      accept(): void;
      reject(): void;
    }
  | {
      readonly type:
        | 'streamlocal-forward@openssh.com'
        | 'cancel-streamlocal-forward@openssh.com';
      readonly path: string;
      accept(): void;
      reject(): void;
    };

/** A session channel that the server accepted. */
export class ServerSession {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
  requests(): AsyncIterable<SessionRequest>;
  /** Sends exit-status, or exit-signal, and closes the channel. When stdout or stderr failed, such as with `ssh: the channel is closed` for a client that left before it took the output, it closes the channel with no status and rejects with that error. */
  exit(
    status:
      | number
      | {
          readonly signal: SignalName | `${string}@${string}`;
          readonly coreDumped?: boolean;
          readonly errorMessage?: string;
        },
  ): Promise<void>;
}

export type SessionRequest =
  | {
      readonly type: 'env';
      readonly name: string;
      readonly value: string;
      accept(): void;
      reject(): void;
    }
  | {
      readonly type: 'pty-req';
      readonly term: string;
      readonly size: WindowSize;
      readonly modes: TerminalModes;
      accept(): void;
      reject(): void;
    }
  | { readonly type: 'window-change'; readonly size: WindowSize }
  | {
      readonly type: 'signal';
      readonly name: SignalName | `${string}@${string}`;
    }
  | {
      readonly type: 'exec';
      readonly command: string;
      accept(): void;
      reject(): void;
    }
  | {
      readonly type: 'shell' | 'auth-agent-req@openssh.com';
      accept(): void;
      reject(): void;
    };

// @zukhruf/ssh/agent, which also exports the types PrivateKey, PublicKey and Signer

import type { Duplex } from 'node:stream';

import type { PrivateKey, PublicKey, Signer } from '@zukhruf/ssh';

/** A client of an agent over a socket that the caller connected. Go's agent.NewClient. draft-ietf-sshm-ssh-agent. */
export class AgentClient {
  constructor(socket: Duplex);
  /** The keys of the agent, in its order. A key that the package cannot parse, such as a certificate, is left out. Go's List. */
  list(): Promise<AgentKey[]>;
  /** One signer for each key; each signature is a request to the agent. Go's Signers. */
  signers(): Promise<Signer[]>;
  /** The signature blob. Without `algorithm`, an RSA key signs with ssh-rsa. Go's SignWithFlags. */
  sign(
    key: PublicKey,
    data: Uint8Array,
    options?: { readonly algorithm?: 'rsa-sha2-256' | 'rsa-sha2-512' },
  ): Promise<Uint8Array>;
  /** lifetime in ms, as ssh-add -t (rounded up to whole seconds); confirm, as ssh-add -c. Go's Add. */
  add(
    key: PrivateKey,
    options?: {
      readonly comment?: string;
      readonly lifetime?: number;
      readonly confirm?: boolean;
    },
  ): Promise<void>;
  remove(key: PublicKey): Promise<void>;
  removeAll(): Promise<void>;
  /** The agent lists no key and signs nothing until unlock with the same passphrase. Go's Lock. */
  lock(passphrase: string): Promise<void>;
  unlock(passphrase: string): Promise<void>;
}

export interface AgentKey {
  readonly key: PublicKey;
  readonly comment: string;
}

// @zukhruf/ssh/control, which also exports the types Session, SignalName,
// signalNames, TerminalModes and WindowSize

import type { Duplex } from 'node:stream';

import type { Session } from '@zukhruf/ssh';

/** The two calls of Client that open a channel, which a control master serves. A Client is one; so is a wrapper of the host's that bounds or counts the opens of a client (ADR 0014). */
export interface ChannelOpener {
  dial(network: 'tcp' | 'unix', address: string): Promise<Duplex>;
  newSession(): Session;
}

/** Serves the channels of a client to other processes on a Unix socket. OpenSSH's ControlMaster and ControlPath. */
export class ControlMaster implements AsyncDisposable {
  /** Listens on `path`. Disposal stops the listener and closes each channel that the master serves; it does not close `client`. */
  static listen(client: ChannelOpener, path: string): Promise<ControlMaster>;
  readonly path: string;
  /** The listener no longer keeps the Node process alive; the master still serves. Node's Server#unref. */
  unref(): void;
  /** Undoes unref(). Node's Server#ref. */
  ref(): void;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Opens channels through the master at `path`, one connection to the socket for each channel. */
export class ControlClient {
  constructor(path: string);
  /** As Client#dial. */
  dial(network: 'tcp' | 'unix', address: string): Promise<Duplex>;
  /** As Client#newSession. */
  newSession(): Session;
}

// @zukhruf/ssh/knownhosts, which also exports the type PublicKey

import type { PublicKey } from '@zukhruf/ssh';

/** The keys of the known hosts files. Go's ssh/knownhosts. */
export class KnownHosts {
  /** Reads the files in order; a missing file is empty. Go's knownhosts.New. */
  static read(files: readonly string[]): Promise<KnownHosts>;
  /** Throws KeyError or RevokedError. Looks up [hostname]:port when the port is not 22. */
  check(hostname: string, port: number, key: PublicKey): void;
  /** The algorithms of the known keys of the host first, then the rest of `offered`. Default `offered`: each one that the package supports. */
  hostKeyAlgorithms(
    hostname: string,
    port: number,
    offered?: readonly string[],
  ): string[];
  /** Appends a line to the first file, hashed when `hash` is true. Go's knownhosts.Line. */
  add(
    hostname: string,
    port: number,
    key: PublicKey,
    options: { readonly hash: boolean },
  ): Promise<void>;
}

/** Go's knownhosts.KnownKey. */
export interface KnownKey {
  readonly key: PublicKey;
  readonly file: string;
  readonly line: number;
}

/** Go's knownhosts.KeyError: an empty `want` means an unknown host. */
export class KeyError extends Error {
  readonly host: string;
  readonly want: readonly KnownKey[];
}

/** Go's knownhosts.RevokedError. */
export class RevokedError extends Error {
  readonly host: string;
  readonly revoked: KnownKey;
}

// @zukhruf/ssh/config, which also exports the types AuthMethod, ChannelOpener,
// Client, ClientConfig, HostKeyCallback, Prompt, PublicKey, RemoteListener,
// Session, Signer, SignalName, signalNames, TerminalModes and WindowSize

import type { Clock } from '@zukhruf/async';
import type { Client } from '@zukhruf/ssh';
import type { ChannelOpener } from '@zukhruf/ssh/control';

export type Environment = Readonly<Record<string, string | undefined>>;

/** The settings of OpenSSH for one destination, as ssh -G prints them. */
export class OpenSshConfig {
  /** Runs ssh -G <flags> -- <destination> with `environment`, and resolves each jump host of the route with its own ssh -G. */
  static resolve(
    destination: string,
    options: {
      readonly flags?: readonly string[];
      readonly environment: Environment;
      readonly signal?: AbortSignal;
    },
  ): Promise<OpenSshConfig>;
  readonly destination: string;
  readonly hostname: string;
  readonly port: number;
  readonly user: string;
  readonly hostKeyAlias: string | undefined;
  readonly knownHostsFiles: {
    readonly user: readonly string[];
    readonly global: readonly string[];
  };
  /** ssh -G prints true, false, ask or accept-new: 'yes', 'no', 'ask', 'accept-new'. */
  readonly strictHostKeyChecking: 'yes' | 'ask' | 'accept-new' | 'no';
  readonly hashKnownHosts: boolean;
  /** Without the algorithms that ssh2 does not have. */
  readonly hostKeyAlgorithms: readonly string[];
  /** The agent socket; undefined for IdentityAgent none, or no SSH_AUTH_SOCK. */
  readonly identityAgent: string | undefined;
  /** With ~ expanded from HOME of the environment. ssh -G prints % tokens and ${VAR} here unexpanded (ssh expands them only when it loads the keys), so a file named with them is not found and its key is not offered: fewer keys, as ADR 0004 allows for a setting that the package does not read. */
  readonly identityFiles: readonly string[];
  readonly identitiesOnly: boolean;
  readonly route: Route;
  /** ms; undefined for none or 0. */
  readonly connectTimeout: number | undefined;
  /** undefined when ServerAliveInterval is 0. */
  readonly keepalive:
    { readonly interval: number; readonly countMax: number } | undefined;
  /** undefined for any. */
  readonly addressFamily: 4 | 6 | undefined;
  readonly setEnv: ReadonlyMap<string, string>;
  readonly sendEnv: readonly string[];
  /** ForwardAgent as OpenSSH resolves it: no, yes (the agent at SSH_AUTH_SOCK of the environment), or a socket path (a $NAME value is read from the environment; a $NAME that it does not set is off, as in ssh.c). dial sets ClientConfig.agentForwarding from it. */
  readonly forwardAgent: ForwardAgent;
  /** Connects by the route, checks the host key under the policy, authenticates with the agent, then the identity files, and sets sessionEnv from setEnv and sendEnv, and agentForwarding from forwardAgent. */
  dial(options: {
    readonly clock: Clock;
    readonly signal?: AbortSignal;
  }): Promise<Client>;
  /** A connection that the processes of the user share by ControlMaster and ControlPath, as OpenSSH shares one: auto joins the master at ControlPath or becomes it, no only joins one, yes becomes it. With ControlPath none it is a connection of this process alone, as dial() always is. */
  share(options: {
    readonly clock: Clock;
    readonly signal?: AbortSignal;
  }): Promise<SharedConnection>;
}

/** One SSH connection to a host that the processes of the user share. It has the two calls of Client that open a channel. A new one keeps the process alive until unref(), as a Client does. close() ends this process's use: the connection closes once no process uses it. */
export interface SharedConnection extends ChannelOpener, AsyncDisposable {
  ref(): void;
  unref(): void;
  close(): Promise<void>;
}

export class SharedConnectionWarning extends Error {
  readonly code: 'ZUKHRUF_SSH_SHARED_CONNECTION_ELECTION_FAILED';
  readonly detail: string; // socket: <path>
  constructor(failure: unknown, subject: { socket: string });
}

/** How dial reaches the host. OpenSSH uses one of the three: ProxyJump and ProxyCommand exclude each other. */
export type Route =
  | { readonly kind: 'direct' }
  /** ProxyCommand, with its tokens not yet expanded (ADR 0010). */
  | { readonly kind: 'proxy-command'; readonly command: string }
  /** ProxyJump, in the order of the list. Only the first jump host has a route of its own (ADR 0006). */
  | {
      readonly kind: 'jump';
      readonly jumpHosts: readonly [FirstJumpHost, ...JumpHost[]];
    };

/** Whose agent the remote host may use: none, the agent at SSH_AUTH_SOCK, or the agent at a socket path. */
export type ForwardAgent =
  | { readonly kind: 'off' }
  | { readonly kind: 'agent' }
  | { readonly kind: 'socket'; readonly path: string };

/** The resolved settings of a jump host, by its own ssh -G, with no route: OpenSSH reaches a jump host after the first through the one before it, and reads no ProxyJump or ProxyCommand of its config. A jump host opens no session, so it has no session env and no agent forwarding. */
export type JumpHost = Omit<
  OpenSshConfig,
  'route' | 'setEnv' | 'sendEnv' | 'forwardAgent' | 'dial' | 'share'
>;

/** The first jump host: the one jump host that follows its own ProxyJump or ProxyCommand. */
export interface FirstJumpHost extends JumpHost {
  readonly route: Route;
}
```

## Why not an npm package

The package depends on ssh2 for the protocol, and adds the rest: the known hosts, `ssh -G`, the agent and identity files from the config, jump hosts, the `AbortSignal` of each call, the clock, and the API of Go ([ADR 0003](./docs/adr/0003-ssh2-speaks-the-protocol.md)). The search of npm on 2026-11-17 found no package that gives that rest:

| Package                      | Last release | Downloads a week | Packages | Why it is not the package                                                                                                          |
| ---------------------------- | ------------ | ---------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ssh2` 1.17.0                | 2025-08-20   | 21.2M            | 8        | The protocol base. No known_hosts, no config, no `AbortSignal`, no certificate host keys; `privateKey` takes bytes. One maintainer |
| `node-ssh` 14.0.0            | 2026-11-16   | 467k             | 12       | Wraps ssh2 and adds nothing that this package needs                                                                                |
| `ssh2-promise` 1.0.3         | 2022-06-19   | 23k              | 14       | No streamlocal; stale                                                                                                              |
| `tunnel-ssh` 5.2.0           | 2024-12-15   | 406k             | 9        | A port-forward helper                                                                                                              |
| `@microsoft/dev-tunnels-ssh` | 2026-08-24   | 46k              | 13       | Its own stack; no agent client, no streamlocal message                                                                             |
| `ssh-config` 5.3.0           | 2026-09-11   | 234k             | 1        | A parser: no `Include`, `Match exec` behind an option, no defaults, no `%h` or `%p`. `ssh -G` needs no package                     |
| `sshpk` 1.18.0               | 2023-10-19   | 21.8M            | 10       | Parses keys and certificates; no known_hosts parser; stale                                                                         |
| `known_hosts` 1.0.3          | 2016-03-31   | 10               | 0        | Only `\|1\|` entries, no markers; dead                                                                                             |

ssh2's footprint is 8 packages. Its optional native parts, `sshcrypto.node` and `cpu-features`, stay unbuilt. zukhruf's `.npmrc` sets `strict-allow-scripts=true`, so an install fails when a dependency has an install script that `allowScripts` does not name. The root `allowScripts` lists `"ssh2": false` and `"cpu-features": false`, and a consumer with `strict-allow-scripts` adds the same two lines. ssh2 falls back to JavaScript when they are missing (`protocol/crypto.js:30-33`, `protocol/constants.js:5-8`); `src/ssh2-javascript-crypto.test.ts` proves a handshake with the native parts absent, which answers the Electron concern of [docker ADR 0001](../docker/docs/adr/0001-the-client-speaks-the-engine-api-not-the-docker-cli.md).

## What each repository changes

The package leads. Each repository below changes to fit it, with no adapter, and no consumer shapes the API ([ADR 0001](./docs/adr/0001-the-scope-and-the-name-of-gos-ssh-package.md)).

| Repository and file                                                                       | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Backlog          |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `@zukhruf/docker`: `src/transport.ts`, `src/ssh-connection.ts`                            | `SocketTransport` and `SshTransport` become one HTTP transport over a dial function, as moby's `WithDialContext` takes docker/cli's `helper.Dialer` (`client/client_options.go`, `cli/context/docker/load.go`). `unix://` and `npipe://` dial through `node:net`. `ssh://` resolves an `OpenSshConfig` with `sshFlags` (and `-o ConnectTimeout=30` when they do not name it, as the Docker CLI), holds one `Client`, and dials `client.dial('unix', <engine socket>)` for each HTTP connection. Docker finds the engine socket itself: a session runs `docker context inspect --format '{{.Endpoints.docker.Host}}'` on the remote host. When the server refuses the dial, docker refuses with a clear error that names the server's refusal and the fixes: rootless Docker, whose socket is under `/run/user/<uid>`, or an OpenSSH server. It has no `docker system dial-stdio` fallback (Ezz, 2026-11-17: "Refuse with a clear error"); Podman's `connection_stdio.go` fallback was the precedent that lost. `SshExitError` goes; the errors of this package become the `cause` of `ConnectionFailedError`. New ADRs supersede the connection helper of docker ADR 0002 and all of ADR 0010. | #4503            |
| `@zukhruf/docker`: `src/testing/ssh-stand-in.ts`                                          | The fake `ssh` binary of the attach, disposal, local-engine and ssh-engine tests gave way to a real OpenSSH `sshd` child whose sessions reach the local engine (`src/testing/engine-sshd.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `@zukhruf/docker`: `README.md`, `CONTEXT.md`                                              | Line 5 and the `package.json` description ("no third-party dependencies"), the `ssh` rows of the errors, and the section "SSH engines". The terms "Connection helper" and "Connection failure"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | #4503            |
| `@zukhruf/testing`: `src/docker/host.ts`                                                  | `shell()` runs a session, with the input on `stdin`, through one `Client` of the process from `dial()`; before #7229 step c, in a run, through the run's `ControlMaster`. Since 63448708 `forward()` is gone: a test reaches a published port directly at the engine host's address (testing ADR 0049). `sshArgs()`, the remote `cat`, the forward folder, its record and the 1 s kill are gone (9300e953).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `@zukhruf/testing`: `src/scripts/docker-global-setup.ts`, `src/scripts/run-connection.ts` | Deleted (#7229 step c): each test process is a run of its own, and its Docker client reaches an SSH engine through `share()` with `ControlPath none`, a connection of the process alone (testing ADR 0050), so no global setup holds the run's `Client` or serves it from `/tmp/zukhruf-testing-<run id>/`. The bound of opens in flight of the run's worker moved into `share()` (ADR 0015). `run-cleanup.ts`, the `forward-*` records and the process records went before: no teardown step ran `ssh`, and the reaper removes the host directories (testing ADRs 0023, 0025; fdb7ada9, b1f615a7).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| text2sql: `infra/dokploy/seed/box.ts`                                                     | `ssh()` becomes `output()`. `streamToBox()` becomes `session.start(remoteCommand)` with the local command's stdout piped to `session.stdin`. `SSH_OPTS` become the flags of `OpenSshConfig.resolve`; `StrictHostKeyChecking=accept-new` keeps its meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | #4513 (text2sql) |

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-the-scope-and-the-name-of-gos-ssh-package.md): the scope and the name of Go's ssh package.
- [ADR 0002](./docs/adr/0002-the-connection-runs-in-the-node-process-and-no-helper-process-carries-it.md): the connection runs in the Node process, and no helper process carries it.
- [ADR 0003](./docs/adr/0003-ssh2-speaks-the-protocol.md): ssh2 speaks the protocol.
- [ADR 0004](./docs/adr/0004-openssh-resolves-the-config-through-ssh-g.md): OpenSSH resolves the config through ssh -G.
- [ADR 0005](./docs/adr/0005-host-keys-are-checked-as-gos-knownhosts-checks-them-under-openssh-stricthostkeychecking.md): host keys are checked as Go's knownhosts checks them, under OpenSSH's StrictHostKeyChecking.
- [ADR 0006](./docs/adr/0006-a-jump-host-is-a-connection-through-a-channel-of-the-previous-connection.md): a jump host is a connection through a channel of the previous connection.
- [ADR 0007](./docs/adr/0007-keepalive-and-timeouts-come-only-from-the-resolved-config.md): keepalive and timeouts come only from the resolved config.
- [ADR 0008](./docs/adr/0008-the-environment-and-the-clock-are-inputs.md): the environment and the clock are inputs.
- [ADR 0009](./docs/adr/0009-the-caller-forwards-a-local-port-with-node-net-and-client-dial.md): the caller forwards a local port with node:net and client.dial.
- [ADR 0010](./docs/adr/0010-a-proxycommand-runs-as-the-transport-of-the-connection.md): a ProxyCommand runs as the transport of the connection.
- [ADR 0011](./docs/adr/0011-the-package-has-a-server-as-go-and-rust-do.md): the package has a server, as Go and Rust do (superseded in part by ADR 0018).
- [ADR 0012](./docs/adr/0012-a-control-master-serves-the-channels-of-one-connection-to-other-processes.md): a control master serves the channels of one connection to other processes.
- [ADR 0013](./docs/adr/0013-processes-share-a-connection-by-controlmaster-and-controlpath-as-openssh-shares-one.md): processes share a connection by ControlMaster and ControlPath, as OpenSSH shares one (superseded in part by ADR 0016).
- [ADR 0014](./docs/adr/0014-a-control-master-serves-a-channel-opener.md): a control master serves a channel opener (superseded in part by ADR 0015).
- [ADR 0015](./docs/adr/0015-a-shared-connection-has-at-most-32-channel-opens-in-flight-and-a-permit-ends-with-its-open.md): a shared connection has at most 32 channel opens in flight, and a permit ends with its open.
- [ADR 0016](./docs/adr/0016-a-shared-connection-connects-again-after-its-ssh-connection-is-lost-in-every-role.md): a shared connection connects again after its SSH connection is lost, in every role.
- [ADR 0017](./docs/adr/0017-the-end-of-the-loop-over-requests-refuses-each-forward-that-still-waits-for-it.md): the end of the loop over `requests()` refuses each forward that still waits for it.
- [ADR 0018](./docs/adr/0018-a-callback-of-serverconfig-answers-a-global-request-that-is-no-forwarding-request.md): a callback of `ServerConfig` answers a global request that is no forwarding request.
