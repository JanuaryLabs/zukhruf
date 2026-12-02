/**
 * The worker thread that holds the SSH connection of a run on an ssh://
 * engine, which the global setup starts. Under `--test-force-exit` the main
 * thread of the runner calls the global teardown without awaiting it and then
 * exits, so only a thread with its own event loop can close the connection:
 * on the message `close`, this one sends the SSH disconnect and reads the
 * connection to its end, while the teardown waits on `closed`.
 */
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { parentPort, workerData } from 'node:worker_threads';

import type { SshHost } from '@zukhruf/docker';
import { OpenSshConfig } from '@zukhruf/ssh/config';
import { ControlMaster } from '@zukhruf/ssh/control';

import { DockerHost, SSH_FLAGS } from '../docker/host.ts';
import {
  type Run,
  runDockerHost,
  runSocketFolder,
  runSockets,
} from '../docker/run-records.ts';

/** What the global setup gives the thread: the run, its ssh:// engine, and the flag that the thread sets to 1 once the connection is closed. */
export interface RunConnectionData {
  readonly run: Run;
  readonly engine: SshHost;
  readonly closed: Int32Array<SharedArrayBuffer>;
}

/** The thread's first message: the DOCKER_HOST of the test processes. */
export interface RunConnectionReady {
  readonly dockerHost: string;
}

/** The command that gives the engine of the Docker CLI on the engine host, as @zukhruf/docker finds it (docker ADR 0015). */
const ENGINE_HOST_COMMAND =
  "docker context inspect --format '{{.Endpoints.docker.Host}}'";

const { run, engine, closed }: RunConnectionData = workerData;
if (!parentPort) {
  throw new Error("The run's SSH connection runs only as a worker thread.");
}
const port = parentPort;

/**
 * Serves the run's SSH connection to its test processes (ADR 0024): a
 * control master at the run's ssh.sock, and the engine at its docker.sock,
 * where each connection is a channel to the engine's socket on the engine
 * host. Nothing of it keeps the thread alive but the wait for `close`. A path
 * in the endpoint names the engine socket, as @zukhruf/docker reads it
 * (docker ADR 0002 amendment); without one, the Docker CLI on the engine host
 * selects it.
 */
async function serveConnection() {
  const sockets = runSockets(run.id);
  await mkdir(runSocketFolder(run.id), { mode: 0o700 });
  await writeFile(sockets.endpoint, run.endpoint, { mode: 0o600 });
  await using stack = new AsyncDisposableStack();
  const config = await OpenSshConfig.resolve(engine.destination, {
    flags: SSH_FLAGS,
    environment: process.env,
  });
  const client = stack.use(await config.dial({ clock: globalThis }));
  const master = stack.use(await ControlMaster.listen(client, sockets.master));
  const engineSocket =
    engine.socketPath ??
    (await selectedSocket(
      new DockerHost(run.endpoint, { master: sockets.master }),
      run.endpoint,
    ));
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy());
    void client.dial('unix', engineSocket).then(
      (channel) =>
        Promise.allSettled([
          pipeline(socket, channel),
          pipeline(channel, socket),
        ]),
      () => socket.destroy(),
    );
  });
  server.listen(sockets.docker);
  await once(server, 'listening');
  stack.move();
  return { client, master, server };
}

/** The engine socket that the Docker CLI on the engine host selects: only a unix:// engine, which a channel can reach. */
async function selectedSocket(
  host: DockerHost,
  endpoint: string,
): Promise<string> {
  const selected = (await host.shell(ENGINE_HOST_COMMAND)).stdout.trim();
  if (!selected.startsWith('unix://'))
    throw new Error(
      `The Docker CLI on the engine host ${endpoint} selects the engine ${JSON.stringify(selected)}; over SSH the tests reach only a unix:// engine`,
    );
  return selected.slice('unix://'.length);
}

const { client, master, server } = await serveConnection();

async function close(): Promise<void> {
  try {
    // The listeners stop; a connection already open keeps its channel until
    // the disconnect, which ends every channel, as OpenSSH's client does.
    server.close();
    await master[Symbol.asyncDispose]();
    // The close reads until the server closed its end, so no byte of the
    // server waits unread and the connection ends with a FIN.
    await client.close();
  } finally {
    Atomics.store(closed, 0, 1);
    Atomics.notify(closed, 0);
  }
}

port.once('message', () => void close());
port.postMessage({
  dockerHost: runDockerHost(run.id),
} satisfies RunConnectionReady);
