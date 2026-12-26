import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

import { Latch, untilAborted } from '@zukhruf/async';
import { describe, test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';

import { Mutex } from '../../mutex/mutex.ts';
import { isRecord } from '../../shared/is-record.ts';
import {
  skipperBody,
  startThread,
  storeIn,
  threadSource,
} from '../../testing/contract/peers.ts';
import { hold } from '../../testing/hold.ts';
import { modesUrl, mutexUrl } from '../../testing/module-urls.ts';
import {
  type ThreadHost,
  threadSharing as sharing,
  subject as store,
} from '../../testing/subjects/thread.ts';
import { tokensThatFailOnce } from '../../testing/tokens-that-fail-once.ts';
import { ThreadLockCoordinator } from './index.ts';

/** The answer a worker thread reports; the thread's lock requests share its port. */
function lookFrom(worker: Worker): Promise<unknown> {
  return new Promise((resolve) => {
    worker.on('message', (message: unknown) => {
      if (isRecord(message) && 'looked' in message) resolve(message.looked);
    });
  });
}

describe(`Cross-thread mutex with ${store.name}`, { todo: store.todo }, () => {
  test('a thread waits while another thread of the same process holds the key', async (t) => {
    // Arrange: the main thread holds the key.
    await using fixture = await store.fixture(process.env);
    await using host = await store.open(fixture.location);
    const mutex = new Mutex(host.store);
    const finishMain = new Latch();
    const held = mutex.acquire('product:42', () => finishMain.wait());
    const events: string[] = [];
    const thread = startThread(
      sharing,
      host,
      threadSource(
        sharing.module,
        fixture.location,
        `const entering = mutex.acquire('product:42', async () => parentPort.postMessage('entered'));
						 await mutex.acquire('product:43', async () => parentPort.postMessage('had another key'));
						 await entering;`,
      ),
    );
    thread.on('message', (event) => {
      if (typeof event === 'string') events.push(event);
    });

    try {
      // Act: the thread asks for the same key while the main thread holds it,
      // and then for a free key. The answers come in the order of the
      // requests, so a grant of the first key would come before the second key.
      await waitFor(
        () =>
          assert.ok(
            events.includes('had another key'),
            'The thread must get the free key',
          ),
        { signal: t.signal },
      );
      const enteredWhileHeld = events.includes('entered');
      finishMain.open();
      await held;

      // Assert
      assert.equal(
        enteredWhileHeld,
        false,
        'The thread entered while the main thread held the key',
      );
      await waitFor(
        () =>
          assert.ok(
            events.includes('entered'),
            'The thread must enter once the main thread releases',
          ),
        { signal: t.signal },
      );
    } finally {
      finishMain.open();
      await thread.terminate();
    }
  });

  test('a thread whose only pending work is waiting for the key still gets it', async (t) => {
    // Arrange: the main thread holds the key, and the worker thread has nothing to do but wait.
    await using fixture = await store.fixture(process.env);
    await using host = await store.open(fixture.location);
    const mutex = new Mutex(host.store);
    const release = new Latch();
    const held = mutex.acquire('product:42', () => release.wait());
    const thread = startThread(
      sharing,
      host,
      threadSource(
        sharing.module,
        fixture.location,
        `await mutex.acquire('product:42', async () => parentPort.postMessage('entered'));`,
      ),
    );
    const events: string[] = [];
    const asked = new Latch();
    thread.on('message', (event: unknown) => {
      if (typeof event === 'string') events.push(event);
      else asked.open();
    });
    const exited = once(thread, 'exit');

    try {
      // Act: the key stays held until a thread that started after the request,
      // and has nothing to wait for, has ended.
      await untilAborted(asked.wait(), t.signal);
      const idle = startThread(
        sharing,
        host,
        threadSource(
          sharing.module,
          fixture.location,
          `await mutex.isHeld('product:42');`,
        ),
      );
      await once(idle, 'exit', { signal: t.signal });
      release.open();
      await held;
      const code: unknown = (await exited)[0];

      // Assert: waiting kept the thread alive until the grant arrived.
      assert.deepEqual(
        { code, events },
        { code: 0, events: ['entered'] },
        'The waiting thread must stay alive, get the key, and then exit normally',
      );
    } finally {
      release.open();
      await thread.terminate();
    }
  });

  test('messages of its own and unreadable lock messages from a thread leave its locks working', async (t) => {
    // Arrange: the thread posts its own messages to the main thread, and lock envelopes that hold no request.
    await using fixture = await store.fixture(process.env);
    await using host = await store.open(fixture.location);
    const mutex = new Mutex(host.store);
    const thread = startThread(
      sharing,
      host,
      threadSource(
        sharing.module,
        fixture.location,
        `parentPort.postMessage({ type: 'app' });
						 parentPort.postMessage({ '@lock': 42 });
						 parentPort.postMessage({ '@lock': null });
						 parentPort.postMessage({ '@lock': { op: 'acquire' } });
						 await mutex.acquire('product:42', async () => {});
						 parentPort.postMessage('released');`,
      ),
    );
    const events: string[] = [];
    thread.on('message', (event) => {
      if (typeof event === 'string') events.push(event);
    });

    try {
      // Act
      await waitFor(
        () =>
          assert.ok(
            events.includes('released'),
            'The thread must take and release the key after its other messages',
          ),
        { signal: t.signal },
      );
      // A key that is never handed over keeps this await open until the test times out.
      const next = await mutex.acquire(
        'product:42',
        async () => 'granted' as const,
      );

      // Assert
      assert.equal(
        next,
        'granted',
        'The main thread must get the key the thread released',
      );
    } finally {
      await thread.terminate();
    }
  });

  test('a thread that waits for a key ignores a lock message from the main thread that is not a valid answer', async (t) => {
    // Arrange: the main thread holds the key, and the thread asks for it.
    await using fixture = await store.fixture(process.env);
    await using host = await store.open(fixture.location);
    const mutex = new Mutex(host.store);
    const finishMain = new Latch();
    const held = mutex.acquire('product:42', () => finishMain.wait());
    const thread = startThread(
      sharing,
      host,
      threadSource(
        sharing.module,
        fixture.location,
        `parentPort.on('message', (message) => {
							 if (message === 'are you there?') parentPort.postMessage('here');
						 });
						 await mutex.acquire('product:42', async () => parentPort.postMessage('entered'));`,
      ),
    );
    const events: string[] = [];
    let request: string | undefined;
    thread.on('message', (event: unknown) => {
      if (typeof event === 'string') events.push(event);
      const message = isRecord(event) ? event['@lock'] : undefined;
      if (isRecord(message) && typeof message.id === 'string')
        request = message.id;
    });

    try {
      await waitFor(
        () =>
          assert.notEqual(
            request,
            undefined,
            'The thread must ask for the key',
          ),
        { signal: t.signal },
      );

      // Act: a grant for the thread's request, with a token that no coordinator issues.
      thread.postMessage({
        '@lock': { op: 'granted', id: request, token: 'not-a-token' },
      });
      // The thread reads its messages in order, so its answer shows that it has read the grant.
      thread.postMessage('are you there?');
      await waitFor(
        () => assert.ok(events.includes('here'), 'The thread must answer'),
        { signal: t.signal },
      );
      const enteredBeforeRelease = events.includes('entered');
      finishMain.open();
      await held;

      // Assert
      assert.equal(
        enteredBeforeRelease,
        false,
        'The thread entered on a grant that was not valid',
      );
      await waitFor(
        () =>
          assert.ok(
            events.includes('entered'),
            'The thread must enter once the main thread releases',
          ),
        { signal: t.signal },
      );
    } finally {
      finishMain.open();
      await thread.terminate();
    }
  });
});

describe(
  `Holder check across threads with ${store.name}`,
  { todo: store.todo },
  () => {
    test('a look from a worker thread sees a holder in this thread', async () => {
      // Arrange: this thread holds the key until the worker has looked.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const entered = new Latch();
      const release = new Latch();
      const holding = mutex.acquire('report:daily', async () => {
        entered.open();
        await release.wait();
      });
      try {
        await entered.wait();

        // Act
        const looker = startThread(
          sharing,
          host,
          threadSource(
            sharing.module,
            fixture.location,
            `parentPort.postMessage({ looked: await mutex.isHeld('report:daily') });`,
          ),
        );
        const held = await lookFrom(looker);
        await looker.terminate();

        // Assert
        assert.equal(held, true);
      } finally {
        release.open();
        await holding;
      }
    });
  },
);

describe(
  `Acquire modes across threads with ${store.name}`,
  { todo: store.todo },
  () => {
    test('a thread that skips or cancels while another thread holds gets no key, and leaves the key free', async () => {
      // Arrange: the main thread holds the key; a worker (kept alive) tries to skip.
      await using fixture = await store.fixture(process.env);
      await using host: ThreadHost = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const holder = await hold(mutex, 'report:daily');
      const thread = new Worker(
        `
					(async () => {
						const { parentPort } = await import('node:worker_threads');
						const { Mutex } = await import(${JSON.stringify(mutexUrl.href)});
						const { Modes } = await import(${JSON.stringify(modesUrl.href)});
						setInterval(() => {}, 1000);
						const mutex = new Mutex(${storeIn(sharing.module, fixture.location)});
						const report = (message) => parentPort.postMessage(message);
						${skipperBody}
					})();
				`,
        { eval: true },
      );
      sharing.admit(host, thread);
      const results = new Promise<{
        atOnce: unknown;
        afterLimit: unknown;
        cancelled: unknown;
      }>((resolve) => {
        thread.on('message', (message: unknown) => {
          if (!isRecord(message) || message.type !== 'results') return;
          const { atOnce, afterLimit, cancelled } = message;
          resolve({ atOnce, afterLimit, cancelled });
        });
      });

      try {
        // Act
        const reported = await results;
        await holder.release();

        // Assert
        assert.deepEqual(
          {
            atOnce: reported.atOnce,
            afterLimit: reported.afterLimit,
            cancelled: reported.cancelled,
          },
          {
            atOnce: { acquired: false },
            afterLimit: { acquired: false },
            cancelled: 'cancelled',
          },
        );
        assert.equal(
          await mutex.acquire('report:daily', async () => 'next'),
          'next',
          'The key must be free after the holder releases it; the thread that gave up must not keep it',
        );
      } finally {
        await thread.terminate();
      }
    });
  },
);

describe('A worker or child whose token cannot be minted', () => {
  test('a worker thread learns that its acquire failed, takes another key, and that key is free once the thread stops', async (t) => {
    // Arrange: the parent's token source fails for the first grant.
    const coordinator = new ThreadLockCoordinator({
      tokens: tokensThatFailOnce(
        new Error('The token file could not be written.'),
      ),
    });
    const mutex = new Mutex(coordinator);
    const threadStoreUrl = new URL('./thread-store.ts', import.meta.url);
    const thread = new Worker(
      `
          (async () => {
            const { parentPort } = await import('node:worker_threads');
            const { Mutex } = await import(${JSON.stringify(mutexUrl.href)});
            const { ThreadStore } = await import(${JSON.stringify(threadStoreUrl.href)});
            const mutex = new Mutex(new ThreadStore());
            const failure = await mutex.acquire('product:42', async () => 'granted').then(
              (result) => result,
              (error) => ({ error: error.name + ': ' + error.message, cause: error.cause?.message }),
            );
            setInterval(() => {}, 1000);
            await mutex.acquire('product:43', async () => {
              parentPort.postMessage({ type: 'holding', failure });
              await new Promise(() => {});
            });
          })();
        `,
      { eval: true },
    );
    coordinator.adopt(thread);

    try {
      // Act: the thread reports while it holds the second key, and then stops.
      // The port also carries the lock messages, so only the report is read.
      const report = new Promise<unknown>((resolve) => {
        thread.on('message', (message) => {
          if (isRecord(message) && message.type === 'holding')
            resolve(message.failure);
        });
      });
      const failure = await report;
      await thread.terminate();
      const next = await mutex.acquire(
        'product:43',
        async () => 'granted' as const,
        { signal: t.signal },
      );

      // Assert
      assert.deepEqual(failure, {
        error:
          'GrantFailedError: The lock coordinator could not grant "product:42"',
        cause: 'The token file could not be written.',
      });
      assert.equal(
        next,
        'granted',
        'The key of a thread that stopped must be free',
      );
    } finally {
      await thread.terminate();
    }
  });
});
