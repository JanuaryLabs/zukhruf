import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { untilAborted } from '@zukhruf/async';
import {
  ClientDisposedError,
  Docker,
  type EventMessage,
} from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError, NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed, forLogMessage } from '@zukhruf/testing/docker';

import { LeaseLostError, Mutex } from '../../index.ts';
import { hold } from '../../testing/hold.ts';
import {
  engineProxy,
  proxyless,
} from '../../testing/subjects/docker-engine.ts';
import { DockerEngineStore } from './index.ts';

/**
 * The first tests are the design errors that the probes of DockerEngineStore
 * found. The name of each test says what the wrong design broke. The tests
 * after them are the contract of a lock store.
 */

const image = 'node:lts-alpine';
const heartbeatInterval = 500;
const namespaceLabel = 'zukhruf.mutex.namespace';

/**
 * A client of the local engine, with `image` on it, and a new namespace. The
 * store never pulls its image, so the test pulls it before any store starts.
 * The disposal first ends the client, so that no store of the test creates
 * anything later, and then removes each container and volume with the label
 * of the namespace.
 */
async function engine() {
  const docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
  });
  if (!(await docker.images.inspect(image))) await docker.images.pull(image);
  const namespace = `zukhruf-mutex-test-${randomUUID()}`;
  const label = { label: [`${namespaceLabel}=${namespace}`] };
  const { Labels: labels } = await new DockerTestbed({
    environment: process.env,
  }).defaults();
  return {
    docker,
    namespace,
    labels,
    store: (client: Docker = docker) =>
      new DockerEngineStore({
        docker: client,
        image,
        namespace,
        heartbeatInterval,
        labels,
        clock: globalThis,
      }),
    [Symbol.asyncDispose]: async () => {
      await docker[Symbol.asyncDispose]();
      await using cleaner = await Docker.connect({
        clock: globalThis,
        environment: process.env,
      });
      for (const { Id } of await cleaner.containers.list({
        all: true,
        filters: label,
      })) {
        await (await cleaner.containers.find(Id))?.remove({ force: true });
      }
      for (const { Name } of await cleaner.volumes.list({ filters: label })) {
        await (await cleaner.volumes.find(Name))?.remove({ force: true });
      }
    },
  };
}

/** Takes the key in its own process, reports its token, and keeps the key until it is killed. */
const holderSource = (namespace: string, key: string) => `
	import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
	import { Mutex } from ${JSON.stringify(new URL('../../index.ts', import.meta.url).href)};
	import { DockerTestbed } from ${JSON.stringify(import.meta.resolve('@zukhruf/testing/docker'))};
	import { DockerEngineStore } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
	setInterval(() => {}, 1000);
	const docker = await Docker.connect({ clock: globalThis, environment: process.env });
	const { Labels: labels } = await new DockerTestbed({ environment: process.env }).defaults();
	const store = new DockerEngineStore({ docker, image: ${JSON.stringify(image)}, namespace: ${JSON.stringify(namespace)}, heartbeatInterval: ${heartbeatInterval}, labels, clock: globalThis });
	await new Mutex(store).acquire(${JSON.stringify(key)}, async (lease) => {
		process.send({ type: 'holding', token: String(lease.token.value) });
		await new Promise(() => {});
	});
`;

test("a killed holder's key goes to the next waiter", async (t) => {
  // Arrange: another process holds the key.
  await using fixture = await engine();
  await using holder = await new NodeCommand(
    holderSource(fixture.namespace, 'report:daily'),
    { name: 'holder', env: process.env, clock: globalThis },
  ).start({ ready: { message: 'holding' }, signal: t.signal });
  const waiting = new Mutex(fixture.store()).acquire(
    'report:daily',
    async (lease) => lease.token.value,
  );

  // Act
  holder.process.signal('SIGKILL');
  const token = await untilAborted(waiting, t.signal);

  // Assert: the end of the connection of a killed holder ended its claim.
  const holding = holder.messages.find((message) => message.type === 'holding');
  assert.ok(token > BigInt(String(holding?.token)));
});

/** The OpenSSH server of `droppableSshEngine`: a key login as root, with the defaults of sshd for a client that went away. Alpine's sshd_config sets `AllowTcpForwarding no`, which also denies the connect to the engine socket. */
const sshdScript = [
  'apk add --no-cache openssh-server iptables > /dev/null',
  'ssh-keygen -A > /dev/null',
  'mkdir -p /root/.ssh',
  'printf "%s\\n" "$KEY" > /root/.ssh/authorized_keys',
  'exec /usr/sbin/sshd -D -e -o ClientAliveInterval=0 -o TCPKeepAlive=yes -o AllowTcpForwarding=yes -o AllowStreamLocalForwarding=yes -o PermitRootLogin=prohibit-password',
].join(' && ');

/** The exit status of `dropWhenQuiet` while sshd has a byte that its client did not acknowledge. */
const unacknowledged = 3;

/**
 * Drops each packet of port 22 in the network namespace of sshd, both ways,
 * once each established connection of port 22 has no byte that sshd sent and
 * its client did not acknowledge, and exits `unacknowledged` before that
 * (#5612). Such a byte gets retransmitted after the drop, so `tcp_retries2`
 * ends the connection with no keep-alive byte. In /proc/net/tcp and
 * /proc/net/tcp6, column 4 is the state (`01` is ESTABLISHED) and column 5 is
 * `tx_queue:rx_queue` in hex; for an established socket, tx_queue is
 * `write_seq - snd_una`: the bytes that sshd wrote and its client did not
 * acknowledge yet. The check needs one established connection at least, so a
 * table that it cannot read never passes it.
 */
const dropWhenQuiet = [
  `awk '$4 == "01" && $2 ~ /:0016$/ { seen = 1; if ($5 !~ /^0+:/) sent = 1 } END { exit seen && !sent ? 0 : ${unacknowledged} }' /proc/net/tcp /proc/net/tcp6`,
  'iptables -I INPUT -p tcp --dport 22 -j DROP',
  'iptables -I OUTPUT -p tcp --sport 22 -j DROP',
].join(' && ');

/** The first bytes that the server at `host`:`port` sends, or nothing when it closes first. */
async function banner({
  host,
  port,
}: {
  host: string;
  port: number;
}): Promise<string> {
  const socket = connect(port, host);
  try {
    const [data] = await Promise.race([
      once(socket, 'data'),
      once(socket, 'close').then(() => ['']),
    ]);
    return String(data);
  } finally {
    socket.destroy();
  }
}

/**
 * An SSH engine host whose network a test can cut (#5543): an OpenSSH server
 * in a container of the local engine, which reaches that engine at
 * /var/run/docker.sock. sshd sends no probe of its own (`ClientAliveInterval
 * 0`, its default), and TCP keep-alive waits 2 h. `tcp_retries2=5` in the
 * network namespace of the container ends a connection whose data gets no
 * answer after about 12.6 s, instead of about 15.4 min. Platform setup that
 * no product operation exposes: a holder machine that goes away with no
 * close.
 */
async function droppableSshEngine() {
  await using stack = new AsyncDisposableStack();
  const directory = stack.use(
    await new TemporaryFiles().directory('zukhruf-sshd-'),
  );
  const key = join(directory.path, 'id_ed25519');
  const keygen = await new Command(
    'ssh-keygen',
    ['-q', '-t', 'ed25519', '-N', '', '-f', key],
    { env: process.env, clock: globalThis },
  ).run();
  if (keygen.exitCode !== 0) throw new ExitError('ssh-keygen', keygen);
  const service = stack.use(
    await new DockerTestbed({ environment: process.env }).serve(
      {
        Image: 'alpine:latest',
        Entrypoint: ['sh', '-c', sshdScript],
        Env: [`KEY=${(await readFile(`${key}.pub`, 'utf8')).trim()}`],
        HostConfig: {
          CapAdd: ['NET_ADMIN'],
          Sysctls: { 'net.ipv4.tcp_retries2': '5' },
          Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
        },
      },
      {
        internalPort: 22,
        wait: {
          until: async (service, signal) => {
            await forLogMessage('Server listening on ')(service, signal);
            assert.match(await banner(service), /^SSH-2\.0-/);
          },
          timeout: 60_000,
        },
      },
    ),
  );
  const hostKey = await service.container.exec({
    Cmd: ['cat', '/etc/ssh/ssh_host_ed25519_key.pub'],
  });
  const knownHosts = join(directory.path, 'known_hosts');
  await writeFile(
    knownHosts,
    `[${service.host}]:${service.port} ${hostKey.stdout.trim()}\n`,
  );
  const owned = stack.move();
  return {
    /** The ssh:// host of the local engine through the server. */
    host: `ssh://root@${service.host}:${service.port}/var/run/docker.sock`,
    /** The flags of `ssh` that log in with the test's key and trust only the server's host key. */
    flags: [
      '-F',
      '/dev/null',
      '-i',
      key,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-o',
      `UserKnownHostsFile=${knownHosts}`,
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      'StrictHostKeyChecking=yes',
    ],
    /** Drops each packet of port 22 in the server's network namespace, both ways, once the client acknowledged each byte of sshd: no close, no answer and no retransmission reaches either side. */
    async drop(signal: AbortSignal) {
      const dropped = await waitFor(
        async () => {
          const tried = await service.container.exec(
            { Cmd: ['sh', '-c', dropWhenQuiet] },
            { signal },
          );
          assert.notEqual(
            tried.exitCode,
            unacknowledged,
            'sshd has a byte on port 22 that its client did not acknowledge',
          );
          return tried;
        },
        { signal },
      );
      assert.equal(dropped.exitCode, 0, dropped.stderr);
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** Takes the key in its own process through its own SSH connection to `host`, reports its token, and keeps the key until it is killed. */
const sshHolderSource = (
  namespace: string,
  key: string,
  { host, flags }: { host: string; flags: string[] },
) => `
	import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
	import { Mutex } from ${JSON.stringify(new URL('../../index.ts', import.meta.url).href)};
	import { DockerEngineStore } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
	setInterval(() => {}, 1000);
	const docker = await Docker.connect({ clock: globalThis, environment: { ...process.env, DOCKER_HOST: ${JSON.stringify(host)} }, sshFlags: ${JSON.stringify(flags)} });
	const store = new DockerEngineStore({ docker, image: ${JSON.stringify(image)}, namespace: ${JSON.stringify(namespace)}, heartbeatInterval: ${heartbeatInterval}, clock: globalThis });
	await new Mutex(store).acquire(${JSON.stringify(key)}, async (lease) => {
		process.send({ type: 'holding', token: String(lease.token.value) });
		await new Promise(() => {});
	});
`;

// The wait ends at the time limit of the test target, 300 s, with the start of
// the SSH server and the hold. With a keep-alive byte each 15 s, about 12.6 s of
// retransmissions and the waits of the waiter, it ends in about 30 s; with no
// keep-alive byte, TCP keep-alive of the engine's host waits 2 h.
test("a key whose holder machine reaches the engine over SSH and goes away with no close goes to the next waiter within the keep-alive interval and the retransmission limit of the engine's host", async (t) => {
  // Arrange: another process holds the key through an SSH server whose packets the test can drop.
  await using fixture = await engine();
  await using sshd = await droppableSshEngine();
  await using holder = await new NodeCommand(
    sshHolderSource(fixture.namespace, 'report:daily', sshd),
    { name: 'holder', env: process.env, clock: globalThis },
  ).start({ ready: { message: 'holding' }, signal: t.signal });
  const waiting = new Mutex(fixture.store()).acquire(
    'report:daily',
    async (lease) => lease.token.value,
  );

  // Act: the network of the holder machine goes away, and then the holder, so no close reaches the engine's host.
  await sshd.drop(t.signal);
  holder.process.signal('SIGKILL');
  const token = await untilAborted(waiting, t.signal);

  // Assert: the engine's host ended the connection of the gone holder, so its claim ended.
  const holding = holder.messages.find((message) => message.type === 'holding');
  assert.ok(token > BigInt(String(holding?.token)));
});

test('a holder whose client is disposed loses the key, and the cause is the end of the client', async (t) => {
  // Arrange
  await using fixture = await engine();
  const client = await Docker.connect({
    clock: globalThis,
    environment: process.env,
  });
  const handle = await fixture.store(client).acquire('report:daily');

  // Act
  await client[Symbol.asyncDispose]();
  if (!handle.signal.aborted)
    await once(handle.signal, 'abort', { signal: t.signal });

  // Assert
  const reason: unknown = handle.signal.reason;
  assert.ok(reason instanceof LeaseLostError);
  assert.equal(reason.subject, 'report:daily');
  assert.ok(reason.cause instanceof ClientDisposedError);
});

test(
  'a holder that lost its claim during the mint gets no token',
  { skip: proxyless },
  async (t) => {
    // Arrange: a holder read the ladder, and the proxy keeps its create of a rung from the engine.
    await using fixture = await engine();
    await using proxy = await engineProxy(fixture.docker);
    await using staleClient = await Docker.connect({
      clock: globalThis,
      host: proxy.host,
    });
    const ran: string[] = [];
    const beforeRung = proxy.holdRequestsFrom(/^POST \S*\/volumes\/create /);
    const stale = new Mutex(fixture.store(staleClient)).acquire(
      'report:daily',
      async (lease) => {
        ran.push(`stale ${lease.token.value}`);
        return lease.token.value;
      },
    );
    stale.catch(() => {});
    await beforeRung.reached;
    const [claim] = await fixture.docker.containers.list({
      all: true,
      filters: { label: [`${namespaceLabel}=${fixture.namespace}`] },
    });
    assert.ok(claim);
    await (
      await fixture.docker.containers.find(claim.Id)
    )?.remove({
      force: true,
    });
    const next = await hold(new Mutex(fixture.store()), 'report:daily');
    ran.push(`next ${next.token}`);

    // Act: the stale holder creates its rung while the next holder holds, and
    // its next rename meets the claim of the next holder, or its task runs.
    beforeRung.release();
    const afterConflict = proxy.holdAfterNameConflict();
    await untilAborted(
      Promise.race([afterConflict.reached, stale.catch(() => {})]),
      t.signal,
    );
    const whileNextHolds = [...ran];
    await next.release();
    afterConflict.release();
    const token = await untilAborted(stale, t.signal);

    // Assert
    assert.deepEqual(
      whileNextHolds,
      [`next ${next.token}`],
      'A holder whose claim is gone must not run with the token it minted',
    );
    assert.ok(
      token > next.token,
      `The stale caller got ${token} after ${next.token}`,
    );
  },
);

test('the tokens increase after the ladder volumes are removed', async () => {
  // Arrange
  await using fixture = await engine();
  const mutex = new Mutex(fixture.store());
  const first = await mutex.acquire(
    'report:daily',
    async (lease) => lease.token.value,
  );

  // Act: an operator removes the volumes of the namespace, as `docker volume prune -a` does.
  for (const { Name } of await fixture.docker.volumes.list({
    filters: { label: [`${namespaceLabel}=${fixture.namespace}`] },
  })) {
    await (await fixture.docker.volumes.find(Name))?.remove();
  }
  const second = await mutex.acquire(
    'report:daily',
    async (lease) => lease.token.value,
  );

  // Assert
  assert.ok(
    second > first,
    `The token went from ${first} to ${second}, so a stale holder with ${first} can still write`,
  );
});

test('a rung above the engine time still gives a higher token', async () => {
  // Arrange: a rung far above the engine time stands for a clock of the engine that went back.
  // The test makes it, because no operation of the store moves the clock of the engine.
  await using fixture = await engine();
  const mutex = new Mutex(fixture.store());
  await mutex.acquire('report:daily', async () => {});
  const [rung] = await fixture.docker.volumes.list({
    filters: { label: [`${namespaceLabel}=${fixture.namespace}`] },
  });
  assert.ok(rung);
  const high = 2n ** 52n;
  await fixture.docker.volumes.create({
    Name: rung.Name.replace(/\d+$/, String(high)),
    Labels: rung.Labels ?? {},
  });

  // Act
  const token = await mutex.acquire(
    'report:daily',
    async (lease) => lease.token.value,
  );

  // Assert
  assert.equal(token, high + 1n);
});

test(
  'the tokens increase when the container of a waiter is older than the grant of the holder before it and the ladder is removed in between',
  { skip: proxyless },
  async (t) => {
    // Arrange: the container of a waiter runs, and the proxy keeps its rename from the engine.
    await using fixture = await engine();
    await using proxy = await engineProxy(fixture.docker);
    await using waiterClient = await Docker.connect({
      clock: globalThis,
      host: proxy.host,
    });
    const beforeRename = proxy.holdRequestsFrom(
      /^POST \S*\/containers\/[0-9a-f]+\/rename\?/,
    );
    const waiting = new Mutex(fixture.store(waiterClient)).acquire(
      'report:daily',
      async (lease) => lease.token.value,
    );
    waiting.catch(() => {});
    await untilAborted(beforeRename.reached, t.signal);

    // Arrange: a later caller gets the key first, and an operator removes the ladder.
    const holder = await hold(new Mutex(fixture.store()), 'report:daily');
    const rungs = await fixture.docker.volumes.list({
      filters: { label: [`${namespaceLabel}=${fixture.namespace}`] },
    });
    assert.equal(rungs.length, 1);
    for (const { Name } of rungs) {
      await (await fixture.docker.volumes.find(Name))?.remove();
    }

    // Act
    beforeRename.release();
    await holder.release();
    const token = await untilAborted(waiting, t.signal);

    // Assert
    assert.ok(
      token > holder.token,
      `The waiter got ${token} after ${holder.token}, so a stale holder can still write`,
    );
  },
);

test(
  "a holder whose list missed a stale minter's new rung still gets a token above the previous holder's",
  { skip: proxyless },
  async (t) => {
    // Arrange: a rung far above the engine time, so that each mint takes the highest rung + 1, not the engine time.
    // The test makes it, because no operation of the store moves the clock of the engine.
    await using fixture = await engine();
    const labelled = { label: [`${namespaceLabel}=${fixture.namespace}`] };
    const mutex = new Mutex(fixture.store());
    await mutex.acquire('report:daily', async () => {});
    const [rung] = await fixture.docker.volumes.list({ filters: labelled });
    assert.ok(rung);
    await fixture.docker.volumes.create({
      Name: rung.Name.replace(/\d+$/, String(2n ** 52n)),
      Labels: rung.Labels ?? {},
    });
    const previous = await mutex.acquire(
      'report:daily',
      async (lease) => lease.token.value,
    );
    const ladder = async () =>
      (await fixture.docker.volumes.list({ filters: labelled })).map(
        ({ Name }) => BigInt(Name.slice(Name.lastIndexOf('-') + 1)),
      );
    assert.deepEqual(await ladder(), [previous]);

    // Arrange: a stale minter read the ladder, the proxy keeps its create of a rung, and then its claim is removed.
    await using staleProxy = await engineProxy(fixture.docker);
    await using staleClient = await Docker.connect({
      clock: globalThis,
      host: staleProxy.host,
    });
    const staleRung = staleProxy.holdRequestsFrom(
      /^POST \S*\/volumes\/create /,
    );
    const stale = new Mutex(fixture.store(staleClient)).acquire(
      'report:daily',
      async (lease) => lease.token.value,
    );
    stale.catch(() => {});
    await staleRung.reached;
    const [claim, ...others] = await fixture.docker.containers.list({
      all: true,
      filters: labelled,
    });
    assert.ok(claim, 'There is no claim');
    assert.deepEqual(others, []);
    await (
      await fixture.docker.containers.find(claim.Id)
    )?.remove({ force: true });

    // Arrange: the next holder gets the claim, reads the same ladder, and the proxy keeps its create of a rung.
    await using nextProxy = await engineProxy(fixture.docker);
    await using nextClient = await Docker.connect({
      clock: globalThis,
      host: nextProxy.host,
    });
    const nextRung = nextProxy.holdRequestsFrom(/^POST \S*\/volumes\/create /);
    const next = new Mutex(fixture.store(nextClient)).acquire(
      'report:daily',
      async (lease) => lease.token.value,
    );
    next.catch(() => {});
    await nextRung.reached;

    // Act: the stale minter creates the rung above the previous token and removes the rung of the previous holder, and then the next holder creates its rung.
    const previousRung = rung.Name.replace(/\d+$/, String(previous));
    const removals = await fixture.docker.watch({
      filters: { type: ['volume'], event: ['destroy'], volume: [previousRung] },
      signal: t.signal,
    });
    try {
      staleRung.release();
      await removals.find(
        (event: EventMessage) => event.Actor?.ID === previousRung,
      );
    } finally {
      removals.destroy();
    }
    assert.ok(!(await ladder()).includes(previous));
    nextRung.release();
    const token = await untilAborted(next, t.signal);

    // Assert
    assert.ok(
      token > previous,
      `The next holder got ${token} after the previous holder got ${previous}`,
    );
    // The stale minter takes the key after the next holder, so that no request of it is open at the disposal.
    await untilAborted(
      stale.catch(() => {}),
      t.signal,
    );
  },
);

test('tryAcquire gives up on a held key and takes a free one', async () => {
  // Arrange
  await using fixture = await engine();
  await using other = await Docker.connect({
    clock: globalThis,
    environment: process.env,
  });
  const store = fixture.store(other);
  const holder = await hold(new Mutex(fixture.store()), 'report:daily');

  // Act
  const whileHeld = await store.tryAcquire('report:daily');
  await holder.release();
  const afterRelease = await store.tryAcquire('report:daily');
  await afterRelease?.[Symbol.asyncDispose]();

  // Assert
  assert.equal(whileHeld, undefined);
  assert.ok(afterRelease);
  assert.ok(afterRelease.token.value > holder.token);
});

test('isHeld tells a held key from a free one and creates nothing', async () => {
  // Arrange
  await using fixture = await engine();
  const store = fixture.store();
  const labelled = { label: [`${namespaceLabel}=${fixture.namespace}`] };

  // Act
  const free = await store.isHeld('report:daily');
  const containers = await fixture.docker.containers.list({
    all: true,
    filters: labelled,
  });
  const volumes = await fixture.docker.volumes.list({ filters: labelled });
  const holder = await hold(new Mutex(fixture.store()), 'report:daily');
  const rungsBefore = await fixture.docker.volumes.list({
    filters: labelled,
  });
  const held = await store.isHeld('report:daily');
  const rungsAfter = await fixture.docker.volumes.list({ filters: labelled });
  await holder.release();
  const released = await store.isHeld('report:daily');
  const rungsReleased = await fixture.docker.volumes.list({
    filters: labelled,
  });

  // Assert
  assert.equal(free, false);
  assert.deepEqual([containers.length, volumes.length], [0, 0]);
  assert.equal(held, true);
  assert.deepEqual(
    rungsAfter.map(({ Name }) => Name),
    rungsBefore.map(({ Name }) => Name),
    'A look at a held key must not mint a token',
  );
  assert.deepEqual(
    rungsReleased.map(({ Name }) => Name),
    rungsBefore.map(({ Name }) => Name),
    'A look at a free key must not mint a token',
  );
  assert.equal(released, false);
});

test('two namespaces do not share a key or its tokens', async (t) => {
  // Arrange: the second namespace is on the same engine. The ladder of the first namespace has a rung far above the engine time.
  await using first = await engine();
  await using second = await engine();
  const firstMutex = new Mutex(first.store());
  await firstMutex.acquire('report:daily', async () => {});
  const [rung] = await first.docker.volumes.list({
    filters: { label: [`${namespaceLabel}=${first.namespace}`] },
  });
  assert.ok(rung);
  const high = 2n ** 52n;
  await first.docker.volumes.create({
    Name: rung.Name.replace(/\d+$/, String(high)),
    Labels: rung.Labels ?? {},
  });
  const holder = await hold(firstMutex, 'report:daily');

  // Act
  const other = await untilAborted(
    new Mutex(second.store()).acquire(
      'report:daily',
      async (lease) => lease.token.value,
    ),
    t.signal,
  );
  await holder.release();
  const next = await firstMutex.acquire(
    'report:daily',
    async (lease) => lease.token.value,
  );

  // Assert
  assert.ok(
    other < high,
    `The second namespace got ${other}, above the ladder of the first`,
  );
  assert.equal(holder.token, high + 1n);
  assert.equal(next, high + 2n);
});

test('every claim and rung carries the labels of the caller', async () => {
  // Arrange
  await using fixture = await engine();
  const store = new DockerEngineStore({
    docker: fixture.docker,
    image,
    namespace: fixture.namespace,
    heartbeatInterval,
    labels: { 'com.example.owner': fixture.namespace },
    clock: globalThis,
  });

  // Act
  const holder = await hold(new Mutex(store), 'report:daily');
  const filters = { label: [`com.example.owner=${fixture.namespace}`] };
  const claims = await fixture.docker.containers.list({ all: true, filters });
  const rungs = await fixture.docker.volumes.list({ filters });
  await holder.release();

  // Assert
  assert.deepEqual([claims.length, rungs.length], [1, 1]);
});
