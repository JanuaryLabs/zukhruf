import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdir, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { type TestContext, describe } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';

import { type Clock, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';

import { isRecord } from '../../shared/is-record.ts';
import { directorySocket } from '../../testing/directory-socket.ts';
import { linesOf } from '../../testing/lines-of.ts';
import { watch } from '../../testing/watch.ts';
import { PROTOCOL_VERSION } from './handshake.ts';
import { SocketStore } from './index.ts';
import { SessionDirectory } from './session-directory.ts';
import { socketElection } from './socket-election.ts';

/** Makes `store` the leader of `directory` with its first call, and owns both. */
async function serving<Extra extends object>(
  stack: AsyncDisposableStack,
  directory: string,
  store: SocketStore,
  extra: Extra,
) {
  // During a recovery the leader answers its own try busy at once.
  const warmUp = await store.tryAcquire('warm-up');
  await warmUp?.[Symbol.asyncDispose]();
  const owned = stack.move();
  return {
    ...extra,
    directory,
    leader: store,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/**
 * A real store that leads the term after an earlier one that did not shut
 * down cleanly, as after a failover. Each of `sessions` is recorded first, as
 * a process records its session before it connects, with a lease duration of
 * one minute, so the leader grants nothing until each of them sent its
 * end-of-reasserts marker. `clock` is the clock of the leader; `records`
 * gives the record of each session, which a test can dispose as a process
 * that stops frees its presence.
 */
async function leaderAfterFailover(
  sessions: string[],
  clock: Clock = globalThis,
) {
  await using stack = new AsyncDisposableStack();
  const directory = stack.use(
    await new TemporaryFiles().directory('mutex-test-'),
  );
  const earlier = await socketElection(directory.path, globalThis).campaign();
  await earlier?.resign();
  const directoryOfSessions = new SessionDirectory(directory.path, globalThis);
  const records = new Map<string, AsyncDisposable>();
  for (const session of sessions) {
    records.set(
      session,
      stack.use(await directoryOfSessions.record(session, 60_000)),
    );
  }
  const store = stack.use(new SocketStore(directory.path, { clock }));
  return await serving(stack, directory.path, store, { records });
}

/** The end-of-reasserts marker of a session. */
const reasserted = { op: 'reasserted' };

/**
 * A process that talks to the leader on its socket, line by line, the way a
 * follower does. `send` writes all its lines in one write, so the leader reads
 * them in one turn.
 */
async function rawPeer(
  t: TestContext,
  directory: string,
  session: string = randomUUID(),
) {
  const socket = connect(directorySocket(directory).address.path);
  socket.on('error', () => {});
  await once(socket, 'connect');
  const received: Record<string, unknown>[] = [];
  const asked = new Map<
    unknown,
    PromiseWithResolvers<Record<string, unknown>>
  >();
  const reader = linesOf(socket).on('line', (line) => {
    const message: unknown = JSON.parse(line);
    const answer = isRecord(message) ? message : { line };
    const question = asked.get(answer.id);
    if (question) question.resolve(answer);
    else received.push(answer);
  });
  const answered = once(reader, 'line');
  socket.write(
    `${JSON.stringify({ op: 'hello', version: PROTOCOL_VERSION, session })}\n`,
  );
  // The leader must answer the hello.
  await untilAborted(answered, t.signal);
  assert.equal(received.shift()?.op, 'welcome');
  const lines = (requests: unknown[]) =>
    requests.map((request) => `${JSON.stringify(request)}\n`).join('');
  return {
    /** Every answer after the welcome, in order, but the answers to `ask`. */
    received,
    send: (...requests: unknown[]) => {
      socket.write(lines(requests));
    },
    /**
     * Sends one request and gives back its answer. The leader reads the lines
     * of a connection in order, so by then it read every request sent before.
     */
    ask: (request: Record<string, unknown>) => {
      const id = randomUUID();
      const question = Promise.withResolvers<Record<string, unknown>>();
      asked.set(id, question);
      socket.write(lines([{ ...request, id }]));
      return untilAborted(question.promise, t.signal);
    },
    /**
     * Sends `requests` and hangs up, so the leader reads them before the
     * close. Resolves once the leader closed its side too, which it does only
     * after it read the hang-up.
     */
    leave: async (...requests: unknown[]) => {
      const closed = once(socket, 'close');
      socket.end(lines(requests));
      await untilAborted(closed, t.signal);
    },
    drop: () => socket.destroy(),
    get closed() {
      return socket.closed;
    },
    [Symbol.asyncDispose]: async () => {
      socket.destroy();
    },
  };
}

/**
 * Resolves once the leader read and handled every request that `peer` sent
 * during the recovery. It answers a try at once then, busy; the second try goes
 * out after the answer to the first, so an answer that the leader gave to an
 * earlier request in the turn of the first try is in `received` too.
 */
async function handledInRecovery(peer: RawPeer) {
  for (let trip = 0; trip < 2; trip++) {
    const { op } = await peer.ask({ op: 'try', key: 'probe' });
    assert.equal(op, 'busy', 'The recovery must not be over');
  }
}

/**
 * How the leader's own acquire of 'product:42' stands after the recovery. By
 * then another store, which starts only now, has connected and had two turns of
 * a free key. So `waiter`, which asked before, is in the line or has the key.
 */
async function afterTheRecovery(
  t: TestContext,
  { directory }: { directory: string },
  peer: RawPeer,
  waiter: Promise<unknown>,
) {
  const asked = watch(waiter);
  await using other = new SocketStore(directory, { clock: globalThis });
  for (const _turn of [1, 2]) {
    const turn = await other.acquire('free-key', { signal: t.signal });
    await turn[Symbol.asyncDispose]();
  }
  const line = await peer.ask({ op: 'waiting', key: 'product:42' });
  return { waiter: asked.now.status, inLine: line.count };
}

describe('A leader after a failover', () => {
  test('an acquire that arrives during the recovery is granted only after it ends', async (t) => {
    // Arrange
    await using scene = await leaderAfterFailover(['waiter', 'other']);
    await using waiter = await rawPeer(t, scene.directory, 'waiter');
    await using other = await rawPeer(t, scene.directory, 'other');

    // Act
    waiter.send(reasserted, { op: 'acquire', id: 'w', key: 'product:42' });
    await handledInRecovery(waiter);
    const duringRecovery = [...waiter.received];
    other.send(reasserted);

    // Assert
    assert.deepEqual(
      duringRecovery,
      [],
      'Nothing may be granted while a recorded session may still reassert',
    );
    await waitFor(
      () =>
        assert.ok(
          waiter.received.some((response) => response.op === 'granted'),
          'The acquire must be granted once the recovery ends',
        ),
      { signal: t.signal },
    );
  });

  test('a reassert that arrives after the recovery is refused', async (t) => {
    // Arrange: a holder reconnects after its recovery ended, for example after a second connection of its process sent the marker.
    await using scene = await leaderAfterFailover(['holder']);
    await using holder = await rawPeer(t, scene.directory, 'holder');
    holder.send(reasserted);
    // The look of the leader is answered once the recovery is over.
    await scene.leader.isHeld('product:42');

    // Act
    holder.send({ op: 'reassert', id: 'h', key: 'product:42', token: '7' });

    // Assert
    await waitFor(
      () =>
        assert.ok(
          holder.received.length > 0,
          'The leader must answer the reassert',
        ),
      { signal: t.signal },
    );
    assert.deepEqual(holder.received, [{ op: 'rejected', id: 'h' }]);
  });

  test('when two holders reassert one key, the newer token keeps it, and the older one leaving does not free it', async (t) => {
    // Arrange
    await using scene = await leaderAfterFailover(['older', 'newer']);
    await using older = await rawPeer(t, scene.directory, 'older');
    await using newer = await rawPeer(t, scene.directory, 'newer');

    // Act
    older.send(
      { op: 'reassert', id: 'o', key: 'product:42', token: '5' },
      reasserted,
    );
    await handledInRecovery(older);
    newer.send(
      { op: 'reassert', id: 'n', key: 'product:42', token: '9' },
      reasserted,
    );
    await waitFor(
      () =>
        assert.ok(
          older.received.length > 0,
          'The older claim must be answered',
        ),
      { signal: t.signal },
    );
    const olderAnswers = [...older.received];
    // The leader frees the keys of a peer that left in the order it got them, so once this last one is free, the older claim is gone.
    const last = await older.ask({ op: 'acquire', key: 'last-of-older' });
    assert.equal(last.op, 'granted');
    older.drop();
    await untilAborted(scene.leader.acquire('last-of-older'), t.signal);

    // Assert: the older claim is refused, and its disconnect does not free the newer holder's key.
    assert.deepEqual(olderAnswers, [{ op: 'rejected', id: 'o' }]);
    assert.deepEqual(newer.received, [], 'The newer claim must not be refused');
    const next = scene.leader.acquire('product:42');
    assert.deepEqual(
      await afterTheRecovery(t, scene, newer, next),
      { waiter: 'pending', inLine: 1 },
      'The newer holder must still have the key',
    );
    newer.send({ op: 'release', id: 'n' });
    // The key must be free after the newer holder releases it
    await untilAborted(next, t.signal);
  });

  test('a recovering session whose connection closes before its marker, and whose process still runs, keeps the recovery open', async (t) => {
    // Arrange: the presence of the session stays held, as a process that
    // reconnects keeps it. Another session stops. The clock of the leader never
    // moves, so it checks a presence only when a connection closes.
    await using scene = await leaderAfterFailover(
      ['holder', 'stopped'],
      createClock(),
    );
    await using stopped = await rawPeer(t, scene.directory, 'stopped');
    await using holder = await rawPeer(t, scene.directory, 'holder');
    holder.send({ op: 'reassert', id: 'h', key: 'product:42', token: '5' });
    await handledInRecovery(holder);

    // Act: the leader reads the end of the session that runs, and only then the
    // one of the session that stopped, whose record it deletes at its check.
    await holder.leave();
    const waiter = scene.leader.acquire('other-key');
    const asked = watch(waiter);
    const sessions = join(scene.directory, 'sessions');
    await scene.records.get('stopped')?.[Symbol.asyncDispose]();
    await writeFile(join(sessions, 'stopped.json'), '{}');
    await stopped.leave();
    await waitFor(
      async () =>
        assert.ok(
          !(await readdir(sessions)).includes('stopped.json'),
          'The leader must check the session that stopped',
        ),
      { signal: t.signal },
    );

    // Assert
    await using again = await rawPeer(t, scene.directory, 'holder');
    await handledInRecovery(again);
    assert.equal(
      asked.now.status,
      'pending',
      'A closed connection of a session that runs must not end its recovery',
    );
    again.send(reasserted);
    // The marker of the reconnected session must end the recovery
    await untilAborted(waiter, t.signal);
  });

  test('after a reasserter releases in the recovery, a reassert with an older token is still refused', async (t) => {
    // Arrange: a holder reasserts a newer token and then releases the key.
    await using scene = await leaderAfterFailover(['newer', 'stale']);
    await using newer = await rawPeer(t, scene.directory, 'newer');
    await using stale = await rawPeer(t, scene.directory, 'stale');
    newer.send({ op: 'reassert', id: 'newer', key: 'product:42', token: '9' });
    await handledInRecovery(newer);
    newer.send({ op: 'release', id: 'newer' });
    await handledInRecovery(newer);

    // Act: a stale holder from an older term reasserts the same key.
    stale.send({ op: 'reassert', id: 'stale', key: 'product:42', token: '5' });
    await waitFor(
      () =>
        assert.ok(
          stale.received.length > 0,
          'The stale claim must be answered',
        ),
      { signal: t.signal },
    );

    // Assert: the highest token seen still decides, so the stale holder cannot take the key.
    assert.deepEqual(stale.received, [{ op: 'rejected', id: 'stale' }]);
  });
});

type RawPeer = Awaited<ReturnType<typeof rawPeer>>;

describe('Requests that a leader reads in one turn', () => {
  test('a release that arrives while its reassert is being registered frees the key', async (t) => {
    // Arrange
    await using scene = await leaderAfterFailover(['holder']);
    await using holder = await rawPeer(t, scene.directory, 'holder');

    // Act: the holder reasserts and releases in one write, before the claim is registered.
    holder.send(
      { op: 'reassert', id: 'h', key: 'product:42', token: '5' },
      { op: 'release', id: 'h' },
      reasserted,
    );

    // Assert: the key is free once the recovery ends, although the holder is still connected.
    // A released key must not stay held until its connection closes
    await untilAborted(scene.leader.acquire('product:42'), t.signal);
    assert.equal(holder.closed, false);
  });
});
