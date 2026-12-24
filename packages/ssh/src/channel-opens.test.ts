import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { OpenSshConfig, type SharedConnection } from './config.ts';
import { type IncomingChannel, OpenChannelError, ServerConn } from './index.ts';
import { PATH } from './testing/path.ts';
import { startSshClientRig } from './testing/ssh-client.ts';

const noSsh = process.platform === 'win32' ? 'Windows has no ssh -G' : false;

/** The channel opens that one connection has in flight at once (ADR 0015). */
const OPENS_IN_FLIGHT = 32;

/** The open of a forward channel: to a TCP port or to a Unix socket on the host. */
type ForwardOpen = Exclude<IncomingChannel, { type: 'session' }>;

function target(open: ForwardOpen): string {
  return open.type === 'direct-tcpip' ? open.address : open.path;
}

/** Half of the dials go to a Unix socket on the host, half to a TCP port: both kinds of open share the bound. */
const TARGETS = ['/var/run/docker.sock', '127.0.0.1:5432'] as const;

function dialOf(index: number): ['unix' | 'tcp', string] {
  return index % 2 === 0 ? ['unix', TARGETS[0]] : ['tcp', TARGETS[1]];
}

/**
 * An SSH server of this process on 127.0.0.1 that gives each forward open to
 * `forward`, which accepts or rejects it when it likes, and refuses each
 * session. `connections` counts the SSH connections that it accepted.
 */
async function startHost(forward: (open: ForwardOpen) => Promise<void>) {
  let connections = 0;
  const rig = await startSshClientRig(async (socket) => {
    connections++;
    await using conn = await ServerConn.handshake(socket, {
      hostKeys: [rig.hostKey],
      publicKey: () => {},
    });
    for await (const channel of conn.channels()) {
      if (channel.type === 'session') channel.reject();
      else void forward(channel);
    }
  });
  return {
    rig,
    connections: () => connections,
    [Symbol.asyncDispose]: () => rig[Symbol.asyncDispose](),
  };
}

/**
 * How the processes of the user share the connection: the flags of ssh -G
 * that choose it, and how many share() calls of this process use it. Each
 * call after the first joins the master of the first.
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
async function shareAll(
  host: Awaited<ReturnType<typeof startHost>>,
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

void test.each(ROLES, (role) =>
  test(
    `${role.name}: an open that the server refuses gives its permit to the next open, so of ${2 * OPENS_IN_FLIGHT} dials the first ${OPENS_IN_FLIGHT} reject with the refusal and the others open (ADR 0015)`,
    { skip: noSsh },
    async () => {
      // Arrange: the server refuses the first 32 opens, a full set of permits,
      // and accepts each later one.
      const targets: string[] = [];
      await using host = await startHost(async (open) => {
        targets.push(target(open));
        if (targets.length <= OPENS_IN_FLIGHT) open.reject();
        else open.accept().on('error', () => {});
      });
      await using directory = await new TemporaryFiles().directory('ssh-', {
        parent: '/tmp',
      });
      await using stack = new AsyncDisposableStack();
      const shared = await shareAll(host, directory.path, role, stack);
      const channels: Duplex[] = [];
      stack.defer(() => {
        for (const channel of channels) channel.destroy();
      });

      // Act
      const outcomes = await Promise.all(
        Array.from({ length: 2 * OPENS_IN_FLIGHT }, (_, index) => {
          const connection = shared[index % shared.length];
          assert.ok(connection);
          return connection.dial(...dialOf(index)).then(
            (channel) => {
              channels.push(channel);
              return 'opened';
            },
            (error: unknown) =>
              error instanceof OpenChannelError ? 'refused' : String(error),
          );
        }),
      );

      // Assert
      assert.deepEqual(outcomes.toSorted(), [
        ...Array.from({ length: OPENS_IN_FLIGHT }, () => 'opened'),
        ...Array.from({ length: OPENS_IN_FLIGHT }, () => 'refused'),
      ]);
      assert.equal(host.connections(), 1);
    },
  ),
);

void test.each(ROLES, (role) =>
  test(
    `${role.name}: a burst of ${4 * OPENS_IN_FLIGHT} dials has at most ${OPENS_IN_FLIGHT} channel opens in flight on the connection, and each opens to its target while the ones before it stay open (ADR 0015)`,
    { skip: noSsh },
    async () => {
      // Arrange: the server holds the opens until 32 are in flight, or until
      // the last open of the burst came, and then until it refused a session
      // of the same connection; then it accepts them. A session needs no
      // permit, and the server gets the opens in the order sent, so a 33rd
      // open of the burst would arrive before it.
      const dials = 4 * OPENS_IN_FLIGHT;
      const targets: string[] = [];
      let inFlight = 0;
      let most = 0;
      let full = new Latch();
      await using host = await startHost(async (open) => {
        targets.push(target(open));
        inFlight++;
        most = Math.max(most, inFlight);
        const round = full;
        if (inFlight >= OPENS_IN_FLIGHT || targets.length === dials) {
          full = new Latch();
          const [first] = shared;
          assert.ok(first);
          await assert.rejects(
            first.newSession().start('after the burst'),
            OpenChannelError,
          );
          round.open();
        }
        await round.wait();
        inFlight--;
        open.accept().on('error', () => {});
      });
      await using directory = await new TemporaryFiles().directory('ssh-', {
        parent: '/tmp',
      });
      await using stack = new AsyncDisposableStack();
      const shared = await shareAll(host, directory.path, role, stack);

      // Act: no channel closes before the last one opened.
      const channels = await Promise.all(
        Array.from({ length: dials }, (_, index) => {
          const connection = shared[index % shared.length];
          assert.ok(connection);
          return connection.dial(...dialOf(index));
        }),
      );
      for (const channel of channels) channel.destroy();

      // Assert
      assert.equal(channels.length, dials);
      assert.deepEqual(
        targets.toSorted(),
        Array.from(
          { length: dials },
          (_, index) => dialOf(index)[1],
        ).toSorted(),
      );
      assert.equal(most, OPENS_IN_FLIGHT);
      assert.equal(host.connections(), 1);
    },
  ),
);
