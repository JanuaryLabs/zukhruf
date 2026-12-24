import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  ComposeCommandError,
  ComposeStack,
  ComposeStackStartError,
} from './index.ts';
import { app } from './testing/app.ts';
import { IMAGE, engine } from './testing/engine.ts';
import { getThrough } from './testing/through-proxy.ts';

const SLEEP = { image: IMAGE, command: ['sleep', '3600'] };

/** Runs `script`, and is healthy when that has ended. */
function writer(script: string) {
  return {
    image: IMAGE,
    command: ['sh', '-c', `${script}; touch /written; exec sleep 3600`],
    healthcheck: {
      test: ['CMD', 'test', '-e', '/written'],
      interval: '30s',
      start_period: '30s',
      start_interval: '100ms',
    },
  };
}

test('the disposal writes stdout and stderr of each service that ran, and of the ingress, to a directory that it makes', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      web: writer(
        'for i in 1 2 3; do echo "out $$i é"; echo "err $$i" >&2; done; printf "no newline"',
      ),
      silent: SLEEP,
      pair: { ...writer('echo "one of two"'), deploy: { replicas: 2 } },
      // Without the change of the model, the engine would keep nothing of it.
      elsewhere: { ...writer('echo kept'), logging: { driver: 'none' } },
      idle: SLEEP,
    },
  });
  const logDirectory = join(shop.logDirectory, 'a', 'test');
  const stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start(
    { logDirectory, start: ['web', 'silent', 'pair', 'elsewhere'] },
    { signal: t.signal },
  );
  await using _held = stack;
  const refused = await getThrough(stack.proxy, 'http://web:4711/', t.signal);
  assert.equal(refused.status, 403);
  const web = (await scene.containers()).find(
    ({ service }) => service === 'web',
  );
  const container = await scene.docker.containers.find(web?.id ?? '');
  const engineHas = await container?.logs();
  assert.equal(engineHas?.stderr, 'err 1\nerr 2\nerr 3\n');

  // Act
  await stack[Symbol.asyncDispose]();

  // Assert
  assert.deepEqual((await readdir(logDirectory)).toSorted(), [
    'elsewhere.log',
    'ingress.log',
    'pair.log',
    'silent.log',
    'web.log',
  ]);
  const log = (service: string) =>
    readFile(join(logDirectory, `${service}.log`), 'utf8');
  // The engine keeps a line with no end back until the service has ended.
  assert.equal(await log('web'), `${engineHas.output}no newline`);
  assert.equal(await log('silent'), '');
  assert.equal(await log('pair'), 'one of two\none of two\n');
  assert.equal(await log('elsewhere'), 'kept\n');
  assert.match(await log('ingress'), /TCP_DENIED\/403 .*web:4711/);
  assert.deepEqual(await scene.left(), []);
});

test('a log of 7 MB arrives whole', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: { web: writer('seq 1 1000000') },
  });
  const stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

  // Act
  await stack[Symbol.asyncDispose]();

  // Assert
  const lines = Array.from({ length: 1_000_000 }, (_, index) => index + 1);
  const log = await readFile(join(shop.logDirectory, 'web.log'), 'utf8');
  // The hashes, because the message of an unequal text would have both texts.
  assert.equal(
    hash('sha256', log),
    hash('sha256', `${lines.join('\n')}\n`),
    `the log has ${log.length} bytes`,
  );
});

test('a second start with the same directory writes over the logs of the first', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: { web: writer('echo "${NAME} was here"') },
  });
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  });

  // Act
  for (const NAME of ['the first', 'second']) {
    const stack = await stacks.start(
      { logDirectory: shop.logDirectory, variables: { NAME } },
      { signal: t.signal },
    );
    await stack[Symbol.asyncDispose]();
  }

  // Assert
  assert.equal(
    await readFile(join(shop.logDirectory, 'web.log'), 'utf8'),
    'second was here\n',
  );
});

test('a start in which a service fails writes the whole output, of which its error has only the last lines', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      migrate: { image: IMAGE, command: ['sh', '-c', 'seq 1 50; exit 3'] },
      web: {
        ...SLEEP,
        depends_on: {
          migrate: { condition: 'service_completed_successfully' },
        },
      },
    },
  });

  // Act
  const starting = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

  // Assert
  await assert.rejects(starting, (error) => {
    assert.ok(error instanceof ComposeStackStartError, String(error));
    assert.doesNotMatch(error.message, /^1$/m);
    return true;
  });
  assert.equal(
    await readFile(join(shop.logDirectory, 'migrate.log'), 'utf8'),
    `${Array.from({ length: 50 }, (_, index) => index + 1).join('\n')}\n`,
  );
  assert.equal(
    await readFile(join(shop.logDirectory, 'web.log'), 'utf8'),
    '',
    'a service that never ran',
  );
});

test('an aborted start writes what the services said until then', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      first: writer('echo "ready and waiting"'),
      // It starts when `first` has written its line, and never gets healthy.
      stuck: {
        ...SLEEP,
        depends_on: { first: { condition: 'service_healthy' } },
        healthcheck: { test: ['CMD', 'false'], start_period: '1h' },
      },
    },
  });
  const [label] = Object.entries(scene.labels).map((pair) => pair.join('='));
  const events = await scene.docker.watch({
    filters: {
      type: ['container'],
      event: ['start'],
      label: [label ?? '', 'com.docker.compose.service=stuck'],
    },
    signal: t.signal,
  });
  try {
    const abort = new AbortController();
    const starting = new ComposeStack({
      owner: scene.owner,
      environment: process.env,
      clock: globalThis,
      name: 'shop',
      files: [shop.file],
    }).start(
      { logDirectory: shop.logDirectory },
      { signal: AbortSignal.any([abort.signal, t.signal]) },
    );
    await events.find(() => true);
    const reason = new Error('the test aborts the start');

    // Act
    abort.abort(reason);

    // Assert
    await assert.rejects(starting, (error) => error === reason);
    assert.equal(
      await readFile(join(shop.logDirectory, 'first.log'), 'utf8'),
      'ready and waiting\n',
    );
    assert.deepEqual(await scene.left(), []);
  } finally {
    events.destroy();
  }
});

test('a log that cannot be written rejects the disposal with its error, and the other logs are written and the stack is gone', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      web: { ...writer('echo web'), volumes: ['data:/data'] },
      worker: writer('echo worker'),
    },
    volumes: { data: {} },
  });
  const taken = join(shop.logDirectory, 'web.log');
  await mkdir(taken, { recursive: true });
  const stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

  // Act
  const disposal = stack[Symbol.asyncDispose]();

  // Assert
  await assert.rejects(disposal, { code: 'EISDIR', path: taken });
  assert.equal(
    await readFile(join(shop.logDirectory, 'worker.log'), 'utf8'),
    'worker\n',
  );
  assert.deepEqual(await scene.left(), []);
});

test('a failed start whose logs cannot be written still rejects with its ComposeStackStartError, which says both, and leaves nothing', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      sick: {
        ...SLEEP,
        healthcheck: { test: ['CMD', 'false'], interval: '500ms', retries: 1 },
      },
    },
  });
  await writeFile(shop.logDirectory, 'a file, so no directory can be here');

  // Act
  const starting = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

  // Assert
  await assert.rejects(starting, (error) => {
    assert.ok(error instanceof ComposeStackStartError, String(error));
    assert.deepEqual(error.services, [
      { name: 'sick', state: 'running', health: 'unhealthy' },
    ]);
    assert.match(error.message, /did not start: sick failed/);
    assert.match(error.message, /The end of the stack failed too: .*EEXIST/);
    assert.ok(error.cause instanceof SuppressedError);
    assert.ok(error.cause.suppressed instanceof ComposeStackStartError);
    assert.ok(error.cause.suppressed.cause instanceof ComposeCommandError);
    return true;
  });
  assert.deepEqual(await scene.left(), []);
});

test('a relative `logDirectory` rejects the start with a TypeError before anything is made', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({ services: { web: SLEEP } });

  // Act
  const starting = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: 'logs/a-test' }, { signal: t.signal });

  // Assert
  await assert.rejects(starting, {
    name: 'TypeError',
    message:
      '`logDirectory` is "logs/a-test", but it must be an absolute path.',
  });
  const [label = ''] = Object.entries(scene.labels).map((pair) =>
    pair.join('='),
  );
  assert.deepEqual(
    await scene.docker.containers.list({
      all: true,
      filters: { label: [label] },
    }),
    [],
    'not even the owner has started',
  );
});
