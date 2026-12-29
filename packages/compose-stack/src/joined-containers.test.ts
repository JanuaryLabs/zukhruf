import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { ComposeStack } from './index.ts';
import { app } from './testing/app.ts';
import { IMAGE, engine } from './testing/engine.ts';
import { outsider } from './testing/outsider.ts';
import { connectThrough, getThrough } from './testing/through-proxy.ts';

const SLEEP = { image: IMAGE, command: ['sleep', '3600'] };

const NO_IMAGE = { image: 'compose-stack-test.invalid/no-such-image:1' };

test('a service reaches a joined container under each of its names from its first healthcheck on, a client outside does not, and after the disposal the container still runs and is off the network', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using database = await outsider(scene.owner, t.signal);
  await using queue = await outsider(scene.owner, t.signal);
  const before = [await database.state(), await queue.state()];
  await using shop = await app({
    services: {
      web: {
        ...SLEEP,
        ports: ['8080'],
        healthcheck: {
          test: [
            'CMD-SHELL',
            'for name in orders Users.localhost queue; do nc -w 5 $$name 5432 < /dev/null | grep joined || exit 1; done',
          ],
          interval: '100ms',
          retries: 1,
        },
      },
    },
  });

  // Act
  const stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start(
    {
      logDirectory: shop.logDirectory,
      containers: {
        orders: database.id,
        'Users.localhost': database.id,
        queue: queue.id,
      },
    },
    { signal: t.signal },
  );

  // Assert
  {
    await using _stack = stack;
    const [network] = await scene.networks();
    for (const joined of [database, queue])
      assert.ok(
        (await joined.state()).networks.includes(network?.name ?? 'none'),
      );
    const url = 'http://orders:5432/';
    await assert.rejects(stack.fetch(url), {
      name: 'TypeError',
      message: /port 5432 of "orders"/,
    });
    assert.equal((await getThrough(stack.proxy, url, t.signal)).status, 403);
    assert.equal(
      (await connectThrough(stack.proxy, 'orders:5432', t.signal)).status,
      403,
    );
  }
  assert.deepEqual([await database.state(), await queue.state()], before);
  assert.deepEqual(await scene.left(), []);
});

test('an id that no container has rejects the start with an error that has the name and the id, and leaves nothing', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using database = await outsider(scene.owner, t.signal);
  const before = await database.state();
  await using shop = await app({ services: { web: SLEEP } });

  // Act
  const starting = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start(
    {
      logDirectory: shop.logDirectory,
      containers: { users: database.id, orders: 'no-such-container' },
    },
    { signal: t.signal },
  );

  // Assert
  await assert.rejects(starting, {
    message:
      'The engine has no container "no-such-container", which `containers` gives the name "orders".',
  });
  assert.deepEqual(await database.state(), before);
  assert.deepEqual(await scene.left(), []);
});

void test.each(
  [
    {
      twice: 'a service of the files that is called Ingress',
      service: 'Ingress',
      names: [],
      message:
        'The Compose files have a service "Ingress", but that name is the stack\'s own. Rename the service.',
    },
    {
      twice: 'a joined container that is called ingress',
      service: 'web',
      names: ['ingress'],
      message:
        '`containers` has the name "ingress", but that name is the stack\'s own. Give the container another name.',
    },
    {
      twice:
        'a joined container whose name differs from a service only by case',
      service: 'web',
      names: ['Web'],
      message:
        '`containers` has the name "Web", but that name is a service of the Compose files. Give the container another name.',
    },
    {
      twice: 'two joined containers whose names differ only by case',
      service: 'web',
      names: ['orders', 'Orders'],
      message:
        '`containers` has the name "Orders", but that name is already in `containers`. Give the container another name.',
    },
  ],
  ({ twice, service, names, message }) =>
    test(`${twice} rejects the start with a TypeError before anything is created`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      // A create would fail first, because no registry has the image.
      await using shop = await app({ services: { [service]: NO_IMAGE } });

      // Act
      const starting = new ComposeStack({
        owner: scene.owner,
        environment: process.env,
        clock: globalThis,
        name: 'shop',
        files: [shop.file],
      }).start(
        {
          logDirectory: shop.logDirectory,
          containers: Object.fromEntries(
            names.map((name) => [name, 'no-such-container']),
          ),
        },
        { signal: t.signal },
      );

      // Assert
      await assert.rejects(starting, { name: 'TypeError', message });
      assert.deepEqual(await scene.left(), []);
    }),
);
