import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { Duplex, finished } from 'node:stream';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { OpenSshConfig, type SharedConnection } from './config.ts';
import { ServerConn } from './index.ts';
import { PATH } from './testing/path.ts';
import { startSshClientRig } from './testing/ssh-client.ts';

const noSsh = process.platform === 'win32' ? 'Windows has no ssh -G' : false;

/**
 * An SSH server of this process on 127.0.0.1 that accepts each forward open
 * and runs each exec as a command that exits 0. It numbers the SSH
 * connections that it accepts, from 1, and notes the number of the connection
 * of each open. drop() destroys the socket of each connection so far, as a
 * server that restarts or a network that fails drops them. disconnect()
 * closes each connection so far as a server closes it, with SSH_MSG_DISCONNECT,
 * and holds back the FIN of its socket, as a FIN that is still on its way; it
 * resolves once each client has ended its side, so after the client read the
 * DISCONNECT.
 */
async function startEndingHost() {
  const sockets: Socket[] = [];
  const conns: ServerConn[] = [];
  const clientEnds: Promise<unknown>[] = [];
  const ended = new Set<Socket>();
  const opens: number[] = [];
  const arrivals = new EventEmitter();
  const rig = await startSshClientRig(async (socket) => {
    sockets.push(socket);
    const connection = sockets.length;
    arrivals.emit('connection', connection);
    // The server runs on this stream, so that disconnect() can hold back the
    // FIN that the server's close sends after its DISCONNECT: for an ended
    // socket, its end and its destroy leave the socket open.
    const transport = new Duplex({
      read: () => {
        socket.resume();
      },
      write: (chunk: Buffer, _encoding, callback) => {
        socket.write(chunk, callback);
      },
      final: (callback) => {
        if (ended.has(socket)) callback();
        else socket.end(callback);
      },
      destroy: (error, callback) => {
        if (!ended.has(socket)) socket.destroy();
        callback(error);
      },
    });
    socket.on('data', (chunk) => {
      if (!transport.push(chunk)) socket.pause();
    });
    socket.once('end', () => {
      transport.push(null);
    });
    socket.once('close', () => {
      transport.destroy();
    });
    clientEnds.push(
      new Promise((resolve) => {
        socket.once('end', resolve);
        socket.once('close', resolve);
      }),
    );
    try {
      await using conn = await ServerConn.handshake(transport, {
        hostKeys: [rig.hostKey],
        publicKey: () => {},
      });
      conns.push(conn);
      for await (const channel of conn.channels()) {
        opens.push(connection);
        if (channel.type !== 'session') {
          channel.accept().on('error', () => {});
          continue;
        }
        const session = channel.accept();
        for await (const request of session.requests()) {
          if (request.type === 'exec') {
            request.accept();
            await session.exit(0);
            break;
          }
          if ('accept' in request) request.accept();
        }
      }
    } catch (error) {
      if (!ended.has(socket)) throw error;
    }
  });
  return {
    rig,
    connections: () => sockets.length,
    opens: () => opens,
    /** The next connection that the server accepts. */
    nextConnection: (): Promise<unknown[]> => once(arrivals, 'connection'),
    drop() {
      for (const socket of sockets) {
        ended.add(socket);
        socket.destroy();
      }
    },
    async disconnect() {
      for (const socket of sockets) {
        ended.add(socket);
        socket.allowHalfOpen = true;
      }
      await Promise.all([...conns.map((conn) => conn.close()), ...clientEnds]);
    },
    /** Destroys the sockets that disconnect() holds open. */
    release() {
      for (const socket of ended) socket.destroy();
    },
    [Symbol.asyncDispose]: () => rig[Symbol.asyncDispose](),
  };
}

/**
 * How this process holds the connection: the flags of ssh -G that choose it,
 * and how many share() calls use it. Each call after the first joins the
 * master of the first.
 */
const ROLES = [
  {
    name: 'with ControlPath none, a connection of this process alone',
    options: (_directory: string) => ['-o', 'ControlPath=none'],
    shares: 1,
  },
  {
    name: 'under ControlMaster no with no master at the socket, a connection of this process alone',
    options: (directory: string) => [
      '-o',
      'ControlMaster=no',
      '-o',
      `ControlPath=${join(directory, 'cm')}`,
    ],
    shares: 1,
  },
  {
    name: 'under ControlMaster yes, the master',
    options: (directory: string) => [
      '-o',
      'ControlMaster=yes',
      '-o',
      `ControlPath=${join(directory, 'cm')}`,
    ],
    shares: 1,
  },
  {
    name: 'under ControlMaster auto, the master and a second share() of this process that joins it',
    options: (directory: string) => [
      '-o',
      'ControlMaster=auto',
      '-o',
      `ControlPath=${join(directory, 'cm')}`,
    ],
    shares: 2,
  },
];

/** The share() calls of a role, on the server of `host`; the first is the connection that the others join. */
async function shareEach(
  host: Awaited<ReturnType<typeof startEndingHost>>,
  directory: string,
  role: (typeof ROLES)[number],
  stack: AsyncDisposableStack,
): Promise<SharedConnection[]> {
  const config = await OpenSshConfig.resolve('test@127.0.0.1', {
    flags: [
      '-F',
      join(host.rig.directory, 'ssh_config'),
      '-p',
      String(host.rig.port),
      ...role.options(directory),
    ],
    environment: { PATH, HOME: directory },
  });
  const shared: SharedConnection[] = [];
  for (let index = 0; index < role.shares; index++) {
    shared.push(stack.use(await config.share({ clock: globalThis })));
  }
  return shared;
}

function failureOf(stream: Duplex): Promise<Error | undefined> {
  return new Promise((resolve) => {
    finished(stream, (error) => resolve(error ?? undefined));
  });
}

void test.each(ROLES, (role) =>
  test(
    `${role.name}: unref'd, when the server drops the SSH connection, the channel open on it fails, and the next dial and the next session each open over a new SSH connection`,
    { skip: noSsh },
    async () => {
      // Arrange: each share() holds one open channel, unref'd as an idle
      // Docker client holds its connection.
      await using host = await startEndingHost();
      await using directory = await new TemporaryFiles().directory('ssh-', {
        parent: '/tmp',
      });
      await using stack = new AsyncDisposableStack();
      const shared = await shareEach(host, directory.path, role, stack);
      const channels: Duplex[] = [];
      stack.defer(() => {
        for (const channel of channels) channel.destroy();
      });
      for (const connection of shared) {
        connection.unref();
        channels.push(await connection.dial('unix', '/var/run/docker.sock'));
      }
      const failures = channels.map(failureOf);

      // Act
      host.drop();
      const failed = await Promise.all(failures);
      const opensBefore = host.opens().length;
      for (const connection of shared) {
        channels.push(await connection.dial('unix', '/var/run/docker.sock'));
        await using session = connection.newSession();
        await session.run('true');
      }

      // Assert
      for (const error of failed) assert.ok(Error.isError(error));
      assert.deepEqual(
        host
          .opens()
          .slice(opensBefore)
          .filter((each) => each === 1),
        [],
      );
      assert.equal(host.opens().length - opensBefore, 2 * shared.length);
    },
  ),
);

void test.each(ROLES, (role) =>
  test(
    `${role.name}: unref'd, when the server closes the SSH connection with SSH_MSG_DISCONNECT and its FIN is still on the way, the channel open on it fails, and the next dial and the next session each open over a new SSH connection`,
    { skip: noSsh },
    async () => {
      // Arrange: each share() holds one open channel, unref'd as an idle
      // Docker client holds its connection.
      await using host = await startEndingHost();
      await using directory = await new TemporaryFiles().directory('ssh-', {
        parent: '/tmp',
      });
      await using stack = new AsyncDisposableStack();
      const shared = await shareEach(host, directory.path, role, stack);
      // Before the close of each share(): a client that still waits for the
      // FIN would wait in its close.
      stack.defer(() => host.release());
      const channels: Duplex[] = [];
      stack.defer(() => {
        for (const channel of channels) channel.destroy();
      });
      for (const connection of shared) {
        connection.unref();
        channels.push(await connection.dial('unix', '/var/run/docker.sock'));
      }
      const failures = channels.map(failureOf);

      // Act
      await host.disconnect();
      const opensBefore = host.opens().length;
      for (const connection of shared) {
        channels.push(await connection.dial('unix', '/var/run/docker.sock'));
        await using session = connection.newSession();
        await session.run('true');
      }
      const failed = await Promise.all(failures);

      // Assert
      for (const error of failed) assert.ok(Error.isError(error));
      assert.deepEqual(
        host
          .opens()
          .slice(opensBefore)
          .filter((each) => each === 1),
        [],
      );
      assert.equal(host.opens().length - opensBefore, 2 * shared.length);
    },
  ),
);

void test.each(ROLES, (role) =>
  test(
    `${role.name}: ref'd and idle, when the server drops the SSH connection, it connects again at once, and its next dial opens over the new SSH connection`,
    { skip: noSsh },
    async () => {
      // Arrange: share() gives a ref'd connection, with no channel open.
      await using host = await startEndingHost();
      await using directory = await new TemporaryFiles().directory('ssh-', {
        parent: '/tmp',
      });
      await using stack = new AsyncDisposableStack();
      const shared = await shareEach(host, directory.path, role, stack);
      const channels: Duplex[] = [];
      stack.defer(() => {
        for (const channel of channels) channel.destroy();
      });
      const reconnected = host.nextConnection();

      // Act
      host.drop();
      const [connection] = await reconnected;
      for (const each of shared) {
        channels.push(await each.dial('unix', '/var/run/docker.sock'));
      }

      // Assert
      assert.equal(connection, 2);
      assert.equal(host.opens().length, shared.length);
      assert.ok(host.opens().every((each) => each > 1));
    },
  ),
);

test(
  "under ControlMaster auto, when the server drops the SSH connection of the master, the master ends the hold of a ref'd share() that joined it, which connects again at once",
  { skip: noSsh },
  async () => {
    // Arrange: the master's share() is unref'd, so it connects again only at
    // its next channel; the joined one stays ref'd.
    await using host = await startEndingHost();
    await using directory = await new TemporaryFiles().directory('ssh-', {
      parent: '/tmp',
    });
    await using stack = new AsyncDisposableStack();
    const role = ROLES[3];
    assert.ok(role);
    const [master, joined] = await shareEach(host, directory.path, role, stack);
    assert.ok(master);
    assert.ok(joined);
    master.unref();
    const reconnected = host.nextConnection();

    // Act
    host.drop();
    const [connection] = await reconnected;

    // Assert
    assert.equal(connection, 2);
  },
);
