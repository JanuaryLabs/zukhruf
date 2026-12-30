import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';

import { untilAborted } from '@zukhruf/async';
import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { type Message, NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import { Mutex } from '../../mutex/mutex.ts';
import { directorySocket } from '../../testing/directory-socket.ts';
import { FencedRegister } from '../../testing/fenced-register.ts';
import { modesUrl, mutexUrl } from '../../testing/module-urls.ts';
import { succeedLastLeader } from '../../testing/succeed-last-leader.ts';
import { watch } from '../../testing/watch.ts';
import { socketElection } from './socket-election.ts';
import {
  type SocketRole,
  SocketStore,
  type SocketStoreOptions,
} from './socket-store.ts';

const socketStoreUrl = new URL('./socket-store.ts', import.meta.url);
const fakeTimersUrl = import.meta.resolve('@sinonjs/fake-timers');
const fencedRegisterUrl = new URL(
  '../../testing/fenced-register.ts',
  import.meta.url,
);

/**
 * A process using the socket store. It reports role changes, stays alive until
 * killed, and waits inside callbacks for `command(name)` messages from the test.
 * `options` are added to the options of its store.
 */
const participant = (
  directory: string,
  body: string,
  options: Pick<SocketStoreOptions, 'leaseDuration'> = {},
) => `
	import { appendFileSync } from 'node:fs';
	import { Mutex } from ${JSON.stringify(mutexUrl.href)};
	import { Modes } from ${JSON.stringify(modesUrl.href)};
	import { SocketStore } from ${JSON.stringify(socketStoreUrl.href)};
	import { FencedRegister } from ${JSON.stringify(fencedRegisterUrl.href)};

	const name = process.argv[1];
	const directory = ${JSON.stringify(directory)};
	const store = new SocketStore(directory, { clock: globalThis, ...${JSON.stringify(options)} });
	store.on('role', (role) => process.send({ type: 'role', role }));
	const mutex = new Mutex(store);
	const commands = new Map();
	process.on('message', (command) => commands.get(command.type)?.resolve());
	const command = (name) => {
		const received = Promise.withResolvers();
		commands.set(name, received);
		return received.promise;
	};
	const journal = (line) => appendFileSync(directory + '/journal.log', name + ':' + line + '\\n');
	${body}
`;

/** Becomes the leader by being the first to need a lock, then idles. */
const leaderBody = `
	await mutex.acquire('warm-up', async () => {});
	process.send({ type: 'ready' });
`;

/**
 * Waits for the key that the holder has, and on `check` asks the leader
 * whether the key is held and tries it once. A new leader answers the look
 * only after its recovery, so the answers come after the holder reasserted
 * its key or lost it: no wait on the time is needed.
 */
const waiterBody = `
	process.send({ type: 'attempted' });
	const entering = mutex.acquire('product:42', async () => journal('enter'));
	await command('check');
	const held = await store.isHeld('product:42');
	const tried = await mutex.acquire('product:42', async () => journal('tried'), { mode: Modes.skipIfBusy() });
	process.send({ type: 'checked', held, acquired: tried.acquired });
	await entering;
	process.send({ type: 'done' });
`;

/** Holds `product:42` inside its callback until `finish`, and reports how the call ended. */
const holderBody = `
	const outcome = await mutex.acquire('product:42', async () => {
		journal('enter');
		process.send({ type: 'entered' });
		await command('finish');
		journal('leave');
	}).then(() => 'ok', (error) => error.name);
	process.send({ type: 'done', outcome });
`;

describe('Socket lock server failover', () => {
  test('a holder keeps its key when the leader dies, and a waiter enters only after it releases', async (t) => {
    // Arrange: a leader, a holder inside its callback, and a waiter behind it.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    await using _successor = succeedLastLeader(directory.path);
    // The leader must start.
    await using leader = await new NodeCommand(
      participant(directory.path, leaderBody),
      { name: 'leader', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'ready' }, signal: t.signal });
    assert.equal(
      leader.messages.find((message) => message.type === 'role')?.role,
      'leader',
      'The first process to need a lock must lead',
    );

    // The holder must enter.
    await using holder = await new NodeCommand(
      participant(directory.path, holderBody),
      { name: 'holder', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'entered' }, signal: t.signal });
    // The waiter must start.
    await using waiter = await new NodeCommand(
      participant(directory.path, waiterBody),
      { name: 'waiter', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'attempted' }, signal: t.signal });
    const journal = async () =>
      (await readFile(join(directory.path, 'journal.log'), 'utf8'))
        .trim()
        .split('\n');

    // Act: the leader dies while the holder is inside its callback.
    leader.process.signal('SIGKILL');
    await leader.process.ended;
    waiter.send({ type: 'check' });
    // The waiter must hear from the next leader, after its recovery.
    await waiter.next('checked', { signal: t.signal });
    const duringFailover = await journal();
    holder.send({ type: 'finish' });

    // Assert: the holder reasserted its key, so the waiter waited for the release.
    assert.deepEqual(
      {
        held: waiter.messages.find((message) => message.type === 'checked')
          ?.held,
        acquired: waiter.messages.find((message) => message.type === 'checked')
          ?.acquired,
      },
      { held: true, acquired: false },
      'The next leader must see the key of the holder, and refuse a try of it',
    );
    assert.deepEqual(
      duringFailover,
      ['holder:enter'],
      'No one may enter while the holder still runs, even across a leader failover',
    );
    // Both must finish.
    await Promise.all([
      holder.next('done', { signal: t.signal }),
      waiter.next('done', { signal: t.signal }),
    ]);
    assert.equal(
      holder.messages.find((message) => message.type === 'done')?.outcome,
      'ok',
      'The holder must keep its lease through the failover',
    );
    assert.deepEqual(await journal(), [
      'holder:enter',
      'holder:leave',
      'waiter:enter',
    ]);
    assert.ok(
      [holder, waiter].some((worker) =>
        worker.messages.some(
          (message) => message.type === 'role' && message.role === 'leader',
        ),
      ),
      'A survivor must take over as leader',
    );
  });

  test('a leader that shuts down while a follower holds a key still lets a waiter enter only after the holder releases', async (t) => {
    // Arrange: a leader, a holder inside its callback, and a waiter behind it.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    await using _successor = succeedLastLeader(directory.path);
    // The leader must start.
    await using leader = await new NodeCommand(
      participant(
        directory.path,
        `${leaderBody}
					await command('dispose');
					await store[Symbol.asyncDispose]();
					process.send({ type: 'disposed' });`,
      ),
      { name: 'leader', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'ready' }, signal: t.signal });
    // The holder must enter.
    await using holder = await new NodeCommand(
      participant(directory.path, holderBody),
      { name: 'holder', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'entered' }, signal: t.signal });
    // The waiter must reach the leader.
    await using waiter = await new NodeCommand(
      participant(directory.path, waiterBody),
      { name: 'waiter', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'role' }, signal: t.signal });
    const journal = async () =>
      (await readFile(join(directory.path, 'journal.log'), 'utf8'))
        .trim()
        .split('\n');
    /** Selects the second role message a worker sends. */
    const secondRole = () => {
      let roles = 0;
      return ({ type }: Message) => type === 'role' && ++roles === 2;
    };

    // Act: the leader shuts down while the holder is inside its callback.
    leader.send({ type: 'dispose' });
    // The leader must shut down.
    await leader.next('disposed', { signal: t.signal });
    // The holder and the waiter must reach the next leader.
    await Promise.all([
      holder.next(secondRole(), { signal: t.signal }),
      waiter.next(secondRole(), { signal: t.signal }),
    ]);
    waiter.send({ type: 'check' });
    // The waiter must hear from the next leader, after its recovery.
    await waiter.next('checked', { signal: t.signal });
    const duringFailover = await journal();
    holder.send({ type: 'finish' });

    // Assert: the holder reasserted its key, so the waiter waited for the release.
    assert.deepEqual(
      {
        held: waiter.messages.find((message) => message.type === 'checked')
          ?.held,
        acquired: waiter.messages.find((message) => message.type === 'checked')
          ?.acquired,
      },
      { held: true, acquired: false },
      'The next leader must see the key of the holder, and refuse a try of it',
    );
    assert.deepEqual(
      duringFailover,
      ['holder:enter'],
      'No one may enter while the holder still runs, even when the leader shuts down',
    );
    // Both must finish.
    await Promise.all([
      holder.next('done', { signal: t.signal }),
      waiter.next('done', { signal: t.signal }),
    ]);
    assert.equal(
      holder.messages.find((message) => message.type === 'done')?.outcome,
      'ok',
      'The holder must keep its lease through the failover',
    );
    assert.deepEqual(await journal(), [
      'holder:enter',
      'holder:leave',
      'waiter:enter',
    ]);
  });

  test(
    'a holder frozen past its lease duration is fenced off and learns its lock was lost',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows cannot freeze a process with SIGSTOP'
          : false,
    },
    async (t) => {
      // Arrange: a fenced register, a leader, and a holder inside its callback.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using _successor = succeedLastLeader(directory.path);
      const register = new FencedRegister(join(directory.path, 'register.db'));
      const writeBody = (then: string) => `
				const outcome = await mutex.acquire('product:42', async (lease) => {
					process.send({ type: 'entered' });
					${then}
					const told = lease.signal.aborted;
					const write = new FencedRegister(directory + '/register.db').write(lease.token);
					process.send({ type: 'wrote', write, told });
				}).then(() => 'ok', (error) => error.name);
				process.send({ type: 'done', outcome });
			`;
      // The leader must start.
      await using leader = await new NodeCommand(
        participant(directory.path, leaderBody),
        { name: 'leader', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'ready' }, signal: t.signal });
      // After it thaws, the holder waits until it learns that its lease was lost, and then writes.
      // The holder must enter.
      await using frozen = await new NodeCommand(
        participant(
          directory.path,
          writeBody(
            `await command('write'); if (!lease.signal.aborted) await new Promise((resolve) => lease.signal.addEventListener('abort', resolve, { once: true }));`,
          ),
          { leaseDuration: 500 },
        ),
        { name: 'frozen', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'entered' }, signal: t.signal });

      // Act: the holder freezes, the leader dies, and a newer holder takes the key.
      // The successor keeps leading while the frozen holder thaws.
      frozen.process.signal('SIGSTOP');
      leader.process.signal('SIGKILL');
      await leader.process.ended;
      await using successor = await new NodeCommand(
        participant(directory.path, writeBody('')),
        { name: 'successor', env: process.env, clock: globalThis },
      ).start({ signal: t.signal });
      try {
        // The successor must get the key once the lease duration of the frozen holder passes.
        await successor.next('done', { signal: t.signal });
        assert.equal(
          successor.messages.find((message) => message.type === 'wrote')?.write,
          'written',
        );
      } finally {
        frozen.process.signal('SIGCONT');
      }
      frozen.send({ type: 'write' });

      // Assert: the register refused the stale holder, and the holder was told it lost the lock.
      // The frozen holder must finish.
      await frozen.next('done', { signal: t.signal });
      assert.equal(
        frozen.messages.find((message) => message.type === 'wrote')?.told,
        true,
        'The thawed holder must be told it lost the key before it writes',
      );
      assert.equal(
        frozen.messages.find((message) => message.type === 'wrote')?.write,
        'stale',
        'A holder superseded while frozen must be fenced off by the register',
      );
      assert.equal(
        frozen.messages.find((message) => message.type === 'done')?.outcome,
        'LeaseLostError',
        'A holder whose reassertion was refused must learn that it lost the lock',
      );
      assert.equal(register.writes(), 1, 'Only the newer holder may write');
    },
  );

  // The leader's short lease duration, not the default of 15 s, must reach
  // the followers through its store.
  test(
    'a leader frozen past its lease duration is ended by a follower, a survivor leads, and the holder keeps its key',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows cannot freeze a process with SIGSTOP'
          : false,
    },
    async (t) => {
      // Arrange: a leader with a short lease, a holder inside its callback,
      // and this process as a follower.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using _successor = succeedLastLeader(directory.path);
      // The leader must start.
      await using leader = await new NodeCommand(
        participant(directory.path, leaderBody, { leaseDuration: 500 }),
        { name: 'leader', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'ready' }, signal: t.signal });
      // The holder must enter.
      await using holder = await new NodeCommand(
        participant(
          directory.path,
          `const outcome = await mutex.acquire('product:42', async () => {
						process.send({ type: 'entered' });
						await command('finish');
					}).then(() => 'ok', (error) => error.name);
					process.send({ type: 'done', outcome });`,
        ),
        { name: 'holder', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'entered' }, signal: t.signal });
      await using store = new SocketStore(directory.path, {
        clock: globalThis,
      });
      const roles: SocketRole[] = [];
      store.on('role', (role) => {
        roles.push(role);
      });
      assert.equal(await store.isHeld('product:42'), true);
      assert.deepEqual(roles, ['follower']);

      // Act: the leader freezes.
      leader.process.signal('SIGSTOP');

      // Assert: a follower ended it, the holder reasserted its key on the
      // successor, and the successor grants the key after the release.
      const end = await untilAborted(leader.process.ended, t.signal);
      assert.equal(
        end.signal,
        'SIGKILL',
        `A follower must end the frozen leader.\n${leader.process.stderrTail()}`,
      );
      assert.equal(
        await store.isHeld('product:42'),
        true,
        'The holder must reassert its key on the successor',
      );
      holder.send({ type: 'finish' });
      // The holder must finish.
      await holder.next('done', { signal: t.signal });
      assert.equal(
        holder.messages.find((message) => message.type === 'done')?.outcome,
        'ok',
        'The holder must keep its lease through the end of the frozen leader',
      );
      assert.equal(
        await new Mutex(store).acquire('product:42', async () => 'entered'),
        'entered',
      );
    },
  );
});

describe('Socket store disposal', () => {
  test('a store disposed while it becomes the leader leaves no lock server and no term behind', async () => {
    // Arrange: the first acquire in a directory makes the store campaign.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const store = new SocketStore(directory.path, {
      clock: globalThis,
    });
    const roles: SocketRole[] = [];
    store.on('role', (role) => {
      roles.push(role);
    });
    const acquiring = watch(store.acquire('product:42'));

    // Act
    await store[Symbol.asyncDispose]();
    // Another store takes the same steps to the lead, and starts them now, so a
    // campaign that outlived the disposal would lead before it, or follow it.
    const nextRoles: SocketRole[] = [];
    {
      await using next = new SocketStore(directory.path, { clock: globalThis });
      next.on('role', (role) => {
        nextRoles.push(role);
      });
      await using _lease = await next.acquire('product:42');
    }

    // Assert
    await using term = await socketElection(
      directory.path,
      globalThis,
    ).campaign();
    assert.ok(term, 'A disposed store must not keep a leadership term');
    assert.deepEqual(roles, [], 'A disposed store must not start serving');
    assert.deepEqual(nextRoles, ['leader'], 'The next store must lead');
    assert.equal(
      acquiring.now.status,
      'rejected',
      'The acquire must fail with its disposed store',
    );
  });
});

describe('Socket store lock server failure', () => {
  test(
    'a leader whose lock server cannot start reports why and ends its term',
    {
      skip:
        process.platform === 'win32'
          ? 'A named pipe has no file that a directory can block'
          : false,
    },
    async () => {
      // Arrange: a directory where the socket file must go makes the lock server fail to start.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const socketPath = directorySocket(directory.path).address.path;
      // The folder of @zukhruf/pipes takes only its user's permissions.
      await mkdir(socketPath, { recursive: true, mode: 0o700 });
      try {
        await using store = new SocketStore(directory.path, {
          clock: globalThis,
        });

        // Act
        const failure = await store.acquire('product:42').then(
          () => undefined,
          (error: unknown) => error,
        );

        // Assert
        const other = `The acquire must fail with the lock server's own start error, got ${String(failure)}`;
        assert.ok(Error.isError(failure), other);
        assert.ok('path' in failure, other);
        assert.equal(failure.path, socketPath, other);
        await using term = await socketElection(
          directory.path,
          globalThis,
        ).campaign();
        assert.ok(
          term,
          'A leader whose lock server failed to start must end its term',
        );
      } finally {
        await rm(socketPath, { recursive: true });
      }
    },
  );

  test('a leader whose role listener throws closes its lock server before ending its term', async () => {
    // Arrange: the first acquire in the directory makes this store the leader.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    await using store = new SocketStore(directory.path, {
      clock: globalThis,
    });
    const listenerFailure = new Error('The role listener failed');
    store.once('role', () => {
      throw listenerFailure;
    });

    // Act
    const failure = await store.acquire('product:42').then(
      () => undefined,
      (error: unknown) => error,
    );

    // Assert: no lock server may outlive its term, or a second leader could grant the same keys.
    assert.equal(failure, listenerFailure);
    const otherLeader = new SocketStore(directory.path, {
      clock: globalThis,
    });
    const roles: SocketRole[] = [];
    otherLeader.on('role', (role) => {
      roles.push(role);
    });
    try {
      const lease = await otherLeader.acquire('product:42');
      await lease[Symbol.asyncDispose]();
      assert.deepEqual(
        roles,
        ['leader'],
        'Another store must lead, not follow a lock server whose term ended',
      );
    } finally {
      await otherLeader[Symbol.asyncDispose]();
    }
  });
});

describe('Socket store roles', () => {
  test(
    'a store on a symlink to a directory follows the leader of that directory',
    {
      skip:
        process.platform === 'win32'
          ? 'A symlink on Windows needs a privilege that a test run may not have'
          : false,
    },
    async (t) => {
      // Arrange: one store leads the directory and holds a key; a second store names the directory through a symlink.
      await using scratch = await new TemporaryFiles().directory('mutex-test-');
      const directory = join(scratch.path, 'locks');
      const link = join(scratch.path, 'link');
      await mkdir(directory);
      await symlink(directory, link);
      await using leader = new SocketStore(directory, { clock: globalThis });
      await using _held = await leader.acquire('product:42');
      await using viaLink = new SocketStore(link, { clock: globalThis });
      const roles: SocketRole[] = [];
      viaLink.on('role', (role) => {
        roles.push(role);
      });

      // Act: a store that never reaches the leader would wait for it until the test's limit.
      const whileHeld = await untilAborted(
        viaLink.tryAcquire('product:42'),
        t.signal,
      );

      // Assert
      assert.equal(whileHeld, undefined);
      assert.deepEqual(roles, ['follower']);
    },
  );

  test('a follower reports the follower role again when it reaches a new leader', async (t) => {
    // Arrange: one store leads, and two stores follow it.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const leader = new SocketStore(directory.path, {
      clock: globalThis,
    });
    await (await leader.acquire('warm-up'))[Symbol.asyncDispose]();
    await using first = new SocketStore(directory.path, {
      clock: globalThis,
    });
    await using second = new SocketStore(directory.path, {
      clock: globalThis,
    });
    const roles = new Map<SocketStore, SocketRole[]>([
      [first, []],
      [second, []],
    ]);
    for (const [store, seen] of roles) {
      store.on('role', (role) => {
        seen.push(role);
      });
      await (await store.acquire('warm-up'))[Symbol.asyncDispose]();
    }

    // Act: the leader stops, and one follower takes over.
    await leader[Symbol.asyncDispose]();
    await waitFor(
      () =>
        assert.ok(
          roles.values().some((seen) => seen.includes('leader')),
          'A follower must take over as leader',
        ),
      { signal: t.signal },
    );
    const stayed = roles.values().find((seen) => !seen.includes('leader'));
    await waitFor(
      () =>
        assert.equal(
          stayed?.length,
          2,
          'The other follower must follow the new leader',
        ),
      { signal: t.signal },
    );

    // Assert
    assert.deepEqual(stayed, ['follower', 'follower']);
  });
});

/**
 * A process that is the only user of the directory: it takes one lock on a
 * clock that never moves, and shuts down cleanly. A wait of a recovery on the
 * clock would never end, so a `done` report shows that the lock took no wait
 * on the clock.
 */
const loneProcess = (directory: string) => `
	import { createClock } from ${JSON.stringify(fakeTimersUrl)};
	import { Mutex } from ${JSON.stringify(mutexUrl.href)};
	import { SocketStore } from ${JSON.stringify(socketStoreUrl.href)};

	const store = new SocketStore(${JSON.stringify(directory)}, { clock: createClock() });
	const mutex = new Mutex(store);
	await mutex.acquire('report:daily', async () => {});
	await store[Symbol.asyncDispose]();
	process.send({ type: 'done' }, () => process.disconnect());
`;

/** The names in the folder `sessions` of `directory`, sorted; none before a store recorded a session. */
async function sessionFiles(directory: string) {
  try {
    return (await readdir(join(directory, 'sessions'))).toSorted();
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return [];
    throw error;
  }
}

describe('Socket store after a clean shutdown', () => {
  test(
    'a lone process after a clean shutdown acquires at once, also while a recorded process is frozen',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows cannot freeze a process with SIGSTOP'
          : false,
    },
    async (t) => {
      // Arrange: a first process leads, a second process follows it with no
      // key and freezes, and the first process shuts down cleanly.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using _successor = succeedLastLeader(directory.path);
      // The first process must lead.
      await using first = await new NodeCommand(
        participant(
          directory.path,
          `${leaderBody}
					await command('dispose');
					await store[Symbol.asyncDispose]();
					process.send({ type: 'done' }, () => process.disconnect());`,
        ),
        { name: 'first', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'ready' }, signal: t.signal });
      // The second process must follow, and so record its session.
      await using frozen = await new NodeCommand(
        participant(directory.path, leaderBody),
        { name: 'frozen', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'ready' }, signal: t.signal });
      frozen.process.signal('SIGSTOP');
      try {
        first.send({ type: 'dispose' });
        // The first process must exit.
        const firstEnd = await untilAborted(first.process.ended, t.signal);
        assert.deepEqual(
          {
            exit: firstEnd,
            done: first.messages.some((message) => message.type === 'done'),
          },
          { exit: { exitCode: 0 }, done: true },
          `The first process must shut down cleanly.\n${first.process.stderrTail()}`,
        );
        const recorded = await sessionFiles(directory.path);

        // Act
        await using next = await new NodeCommand(loneProcess(directory.path), {
          name: 'next',
          env: process.env,
          clock: globalThis,
        }).start({ signal: t.signal });
        // The next process must exit.
        const nextEnd = await untilAborted(next.process.ended, t.signal);

        // Assert
        assert.equal(
          recorded.filter((name) => name.endsWith('.json')).length,
          1,
          'The frozen process must have its session record',
        );
        assert.equal(
          await readFile(join(directory.path, 'leader.epoch'), 'utf8'),
          '2',
          'The next process must lead the second term',
        );
        assert.deepEqual(
          {
            exit: nextEnd,
            done: next.messages.some((message) => message.type === 'done'),
          },
          { exit: { exitCode: 0 }, done: true },
          `The next process must lock with no wait on its clock.\n${next.process.stderrTail()}`,
        );
      } finally {
        frozen.process.signal('SIGCONT');
      }
    },
  );
});

describe('Socket store sessions', () => {
  test('a recorded session whose process was killed before the failover is not waited for, and the listing deletes its files', async (t) => {
    // Arrange: a leader, and a holder with a lease duration of one minute; both are killed.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    await using _successor = succeedLastLeader(directory.path);
    // The leader must start.
    await using leader = await new NodeCommand(
      participant(directory.path, leaderBody),
      { name: 'leader', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'ready' }, signal: t.signal });
    // The holder must enter.
    await using holder = await new NodeCommand(
      participant(directory.path, holderBody, { leaseDuration: 60_000 }),
      { name: 'holder', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'entered' }, signal: t.signal });
    holder.process.signal('SIGKILL');
    await holder.process.ended;
    leader.process.signal('SIGKILL');
    await leader.process.ended;
    // The clock of the new leader never moves, so no deadline and no check at a step of the back-off can end a recovery.
    await using store = new SocketStore(directory.path, {
      clock: createClock(),
    });
    const roles: SocketRole[] = [];
    store.on('role', (role) => {
      roles.push(role);
    });

    // Act
    const lease = await store.acquire('product:42', { signal: t.signal });
    await lease[Symbol.asyncDispose]();

    // Assert
    assert.deepEqual(roles, ['leader']);
    const files = await sessionFiles(directory.path);
    assert.equal(
      files.length,
      2,
      `Only the record and the presence of this store may be left, got ${JSON.stringify(files)}`,
    );
  });
});
