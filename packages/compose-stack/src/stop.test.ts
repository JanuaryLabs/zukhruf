import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { ComposeStack } from './index.ts';
import { app } from './testing/app.ts';
import { IMAGE, engine } from './testing/engine.ts';
import { outsider } from './testing/outsider.ts';

const SLEEP = { image: IMAGE, command: ['sleep', '3600'] };

/** Runs `traps` and then waits for a signal. It is healthy when the traps are set. */
function trapping(traps: string) {
  return {
    image: IMAGE,
    command: [
      'sh',
      '-c',
      `${traps}; touch /ready; while :; do sleep 0.1; done`,
    ],
    healthcheck: {
      test: ['CMD', 'test', '-e', '/ready'],
      interval: '30s',
      start_period: '30s',
      start_interval: '100ms',
    },
  };
}

test('stop sends the stop signal of the service, waits for the end and gives the exit code, also again, and the other services run on', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      api: {
        ...trapping("trap 'exit 9' TERM; trap 'sleep 1; exit 7' INT"),
        stop_signal: 'SIGINT',
      },
      worker: SLEEP,
    },
  });
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

  // Act
  const code = await stack.stop('api', { signal: t.signal });

  // Assert
  assert.equal(code, 7);
  const states = await Promise.all(
    (await scene.containers()).map(async ({ id, service }) => {
      const inspected = await scene.docker.containers.inspect(id);
      return [service, inspected?.State?.Status];
    }),
  );
  assert.deepEqual(
    states.toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    [
      ['api', 'exited'],
      ['worker', 'running'],
    ],
  );
  assert.equal(await stack.stop('api', { signal: t.signal }), 7);
});

test('a service that does not end in its stop_grace_period is killed, which gives 137', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: { api: { ...SLEEP, stop_grace_period: '1s' } },
  });
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

  // Act
  const code = await stack.stop('api', { signal: t.signal });

  // Assert
  assert.equal(code, 137);
});

test('a service has its whole stop_grace_period to end, also one longer than the 10 s of the engine', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      api: {
        ...trapping("trap 'sleep 12; exit 3' TERM"),
        stop_grace_period: '1m',
      },
    },
  });
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

  // Act
  const code = await stack.stop('api', { signal: t.signal });

  // Assert
  assert.equal(code, 3);
});

test('stop of a service that ended before gives its exit code', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: { api: trapping("trap 'exit 5' USR1") },
  });
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });
  const [api] = await scene.containers();
  const container = await scene.docker.containers.find(api?.id ?? '');
  await container?.kill('SIGUSR1');
  await container?.wait({ signal: t.signal });

  // Act
  const code = await stack.stop('api', { signal: t.signal });

  // Assert
  assert.equal(code, 5);
});

void test.each(
  [
    { first: 0, second: 0, expected: 0 },
    { first: 4, second: 0, expected: 4 },
    { first: 0, second: 4, expected: 4 },
    { first: 6, second: 4, expected: 6 },
  ],
  ({ first, second, expected }) =>
    test(`stop of a service with two containers stops both, and gives ${expected} when the first ends with ${first} and the second with ${second}`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using shop = await app({
        services: {
          api: {
            // The DNS of the engine gives the name of the container, which ends with its number.
            ...trapping(
              `case "$$(nslookup "$$(hostname -i)")" in *-api-1.*) trap 'exit ${first}' TERM;; *-api-2.*) trap 'exit ${second}' TERM;; esac`,
            ),
            deploy: { replicas: 2 },
          },
        },
      });
      await using stack = await new ComposeStack({
        owner: scene.owner,
        environment: process.env,
        clock: globalThis,
        name: 'shop',
        files: [shop.file],
      }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

      // Act
      const code = await stack.stop('api', { signal: t.signal });

      // Assert
      assert.equal(code, expected);
      const codes = await Promise.all(
        (await scene.containers()).map(async ({ id }) => {
          const inspected = await scene.docker.containers.inspect(id);
          assert.equal(inspected?.State?.Status, 'exited');
          return inspected.State.ExitCode;
        }),
      );
      assert.deepEqual(
        codes.toSorted((a, b) => Number(a) - Number(b)),
        [first, second].toSorted((a, b) => a - b),
      );
    }),
);

test('a name that is no started service rejects with a TypeError that names it and lists the started ones, and nothing stops', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using database = await outsider(scene.owner, t.signal);
  await using shop = await app({
    services: {
      api: { ...SLEEP, depends_on: ['cache'] },
      cache: SLEEP,
      search: SLEEP,
    },
  });
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start(
    {
      logDirectory: shop.logDirectory,
      start: ['api'],
      containers: { orders: database.id },
    },
    { signal: t.signal },
  );

  // Act
  const names = ['elsewhere', 'search', 'ingress', 'orders', 'API', ''];
  const outcomes = await Promise.allSettled(
    names.map((name) => stack.stop(name, { signal: t.signal })),
  );

  // Assert
  assert.deepEqual(
    outcomes.map((outcome) =>
      outcome.status === 'rejected' ? String(outcome.reason) : outcome.value,
    ),
    names.map(
      (name) =>
        `TypeError: The stack has no started service ${JSON.stringify(name)} to stop. It started api, cache.`,
    ),
  );
  assert.equal((await database.state()).running, true);
  for (const { id, service } of await scene.all()) {
    const inspected = await scene.docker.containers.inspect(id);
    assert.equal(inspected?.State?.Running, true, service);
  }
});

test('an abort of a stop rejects with its reason at once, and the engine goes on: it kills the service at the end of its grace', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: { api: { ...SLEEP, stop_grace_period: '10s' } },
  });
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });
  const [api] = await scene.containers();
  const container = await scene.docker.containers.find(api?.id ?? '');
  const events = await scene.docker.watch({
    filters: { container: [api?.id ?? ''], event: ['kill'] },
    signal: t.signal,
  });
  try {
    const abort = new AbortController();
    const stopping = stack.stop('api', { signal: abort.signal });
    await events.find(() => true);
    const reason = new Error('the test aborts the stop');

    // Act
    abort.abort(reason);

    // Assert
    await assert.rejects(stopping, (error) => error === reason);
    assert.equal((await container?.inspect())?.State?.Running, true);
    const ended = await container?.wait({ signal: t.signal });
    assert.equal(ended?.StatusCode, 137);
  } finally {
    events.destroy();
  }
});

test('the disposal rejects a stop that still waits, and a stop after it, with the TypeError of fetch', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: { api: { ...SLEEP, stop_grace_period: '1h' } },
  });
  const stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });
  await using _held = stack;
  const down = { name: 'TypeError', message: 'The stack is down.' };
  const [api] = await scene.containers();
  const events = await scene.docker.watch({
    filters: { container: [api?.id ?? ''], event: ['kill'] },
    signal: t.signal,
  });
  try {
    const waiting = assert.rejects(stack.stop('api'), down);
    await events.find(() => true);

    // Act
    await stack[Symbol.asyncDispose]();

    // Assert
    await waiting;
    await assert.rejects(stack.stop('api'), down);
    assert.deepEqual(await scene.left(), []);
  } finally {
    events.destroy();
  }
});
