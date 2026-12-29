import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ComposeCommandError,
  ComposeStack,
  ComposeStackStartError,
} from './index.ts';
import { app } from './testing/app.ts';
import { IMAGE, engine } from './testing/engine.ts';

const SLEEP = { image: IMAGE, command: ['sleep', '3600'] };

test('a service that ended with 0 is no failed one, so the message has only the service that failed', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      setup: { image: IMAGE, command: ['echo', 'the setup is done'] },
      migrate: {
        image: IMAGE,
        command: ['sh', '-c', 'echo gave up; exit 3'],
        depends_on: { setup: { condition: 'service_completed_successfully' } },
      },
      web: {
        ...SLEEP,
        depends_on: {
          migrate: { condition: 'service_completed_successfully' },
        },
      },
    },
  });
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  });

  // Act
  const starting = stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );

  // Assert
  await assert.rejects(starting, (error) => {
    assert.ok(error instanceof ComposeStackStartError, String(error));
    assert.deepEqual(error.services, [
      { name: 'migrate', state: 'exited', exitCode: 3 },
      { name: 'setup', state: 'exited', exitCode: 0 },
      { name: 'web', state: 'created' },
    ]);
    assert.match(
      error.message,
      /^The stack shop-[0-9a-f]{8} did not start: migrate failed\.\nmigrate is exited with 3:\ngave up$/,
    );
    return true;
  });
});

test('a service whose program the engine cannot start has no output, so the start rejects with the ComposeCommandError that says why', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      web: { image: IMAGE, command: ['no-such-program'] },
    },
  });
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  });

  // Act
  const starting = stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );

  // Assert
  await assert.rejects(starting, (error) => {
    assert.ok(error instanceof ComposeCommandError, String(error));
    assert.match(error.stderr, /no-such-program/);
    return true;
  });
  assert.deepEqual(await scene.left(), []);
});
