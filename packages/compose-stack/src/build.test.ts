import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Docker } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';

import { ComposeCommandError, ComposeStack } from './index.ts';
import { app } from './testing/app.ts';
import { buildGate } from './testing/build-gate.ts';
import { recordingCli } from './testing/docker-cli.ts';
import { engineOfItsOwn } from './testing/engine-of-its-own.ts';
import { IMAGE, engine, gone, skipRemote } from './testing/engine.ts';
import { keptImages } from './testing/kept-images.ts';
import { stackProcess } from './testing/stack-process.ts';

const DOCKERFILE = `FROM ${IMAGE}\nCOPY version /version\nCMD ["sleep", "3600"]\n`;

async function readVersion(docker: Docker, id = '') {
  const container = await docker.containers.find(id);
  return (await container?.exec({ Cmd: ['cat', '/version'] }))?.output;
}

/** The content of each file in the directory, at any depth. */
async function contents(directory: string) {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  return await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(entry.parentPath, entry.name), 'utf8')),
  );
}

test('a service with `build` runs the image of its folder under a tag of the stack alone, which stays for the next start, and only its kept image stays when the owner ended', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  const foreign = `compose-stack-test-foreign:${crypto.randomUUID()}`;
  await using shop = await app(
    {
      services: {
        Api: {
          build: { context: '.', tags: [foreign] },
          image: foreign,
          pull_policy: 'always',
        },
      },
    },
    { Dockerfile: DOCKERFILE, version: 'one' },
  );
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: kept.name,
    files: [shop.file],
  });

  // Act
  const stack = await stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );

  // Assert
  const [api] = await scene.containers();
  assert.equal(await readVersion(scene.docker, api?.id), 'one');
  assert.match(
    (api?.image ?? '').replace(kept.name, '<name>'),
    /^compose-stack:<name>-[0-9a-f]{8}-Api$/,
  );
  assert.deepEqual(await scene.images(), [api?.image]);
  assert.equal(await scene.docker.images.inspect(foreign), undefined);

  await stack[Symbol.asyncDispose]();
  assert.deepEqual(await scene.left(), []);
  assert.deepEqual(await scene.images(), [api?.image]);

  const next = await stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );
  const [again] = await scene.containers();
  assert.equal(again?.image, api?.image);
  assert.equal(await readVersion(scene.docker, again?.id), 'one');

  await next[Symbol.asyncDispose]();
  await scene.owner[Symbol.asyncDispose]();
  await gone(scene, t.signal);
  assert.deepEqual(await kept.tags(), [`compose-stack-kept:${kept.name}.Api`]);
});

test('two processes with a changed tree between them each run their own image, also in a stack that starts after the build of the other', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  await using shop = await app(
    { services: { api: { build: '.' } } },
    { Dockerfile: DOCKERFILE, version: 'one' },
  );
  await using first = await stackProcess(shop, scene.labels, t.signal, {
    name: kept.name,
  });
  await using second = await stackProcess(shop, scene.labels, t.signal, {
    name: kept.name,
  });
  await first.start();
  await writeFile(join(shop.path, 'version'), 'two');

  // Act
  await second.start();
  await first.start();

  // Assert
  const versions = await Promise.all(
    (await scene.containers()).map(({ id }) => readVersion(scene.docker, id)),
  );
  assert.deepEqual(
    versions.toSorted((a, b) => String(a).localeCompare(String(b))),
    ['one', 'one', 'two'],
  );
});

void test.each(
  [{ imageStore: 'containerd' }, { imageStore: 'classic' }] as const,
  ({ imageStore }) =>
    test(
      `builds of a changed tree at the same time leave one kept image for the service, on the ${imageStore} image store`,
      { skip: skipRemote },
      async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        await using own = await engineOfItsOwn(scene.owner, t.signal, {
          imageStore,
        });
        const kept = keptImages(own.docker);
        const start = async (version: string) => {
          await using shop = await app(
            { services: { api: { build: '.' } } },
            { Dockerfile: DOCKERFILE, version },
          );
          const stacks = new ComposeStack({
            owner: own.owner,
            environment: process.env,
            clock: globalThis,
            name: kept.name,
            files: [shop.file],
          });
          await using _stack = await stacks.start(
            { logDirectory: shop.logDirectory },
            { signal: t.signal },
          );
        };
        await start('one');

        // Act
        await Promise.all(['two', 'three', 'four'].map(start));

        // Assert
        assert.deepEqual(await kept.tags(), [
          `compose-stack-kept:${kept.name}.api`,
        ]);
      },
    ),
);

test('a second ComposeStack with an unchanged tree builds no kept image', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  await using cli = await recordingCli();
  // Content of this test alone: a build of the same content with `no_cache`, as the next test has it, gives BuildKit a second result with other layers.
  await using shop = await app(
    { services: { api: { build: '.' } } },
    { Dockerfile: DOCKERFILE, version: kept.name },
  );
  const start = async () => {
    const stacks = new ComposeStack({
      owner: scene.owner,
      environment: cli.environment,
      clock: globalThis,
      name: kept.name,
      files: [shop.file],
    });
    await using _stack = await stacks.start(
      { logDirectory: shop.logDirectory },
      { signal: t.signal },
    );
  };
  await start();
  assert.deepEqual(await cli.builds(), ['kept', 'own']);

  // Act
  await start();

  // Assert
  assert.deepEqual(await cli.builds(), ['kept', 'own', 'own']);
});

test('the kept image has the layers of the last build, also when the service has `no_cache`', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  await using shop = await app(
    { services: { api: { build: { context: '.', no_cache: true } } } },
    {
      Dockerfile: `${DOCKERFILE}RUN cat /proc/sys/kernel/random/uuid > /random\n`,
      version: kept.name,
    },
  );
  const layers = async () => {
    const stacks = new ComposeStack({
      owner: scene.owner,
      environment: process.env,
      clock: globalThis,
      name: kept.name,
      files: [shop.file],
    });
    await using _stack = await stacks.start(
      { logDirectory: shop.logDirectory },
      { signal: t.signal },
    );
    const [api] = await scene.containers();
    return {
      own: await kept.layers(api?.image ?? ''),
      kept: await kept.layers(`compose-stack-kept:${kept.name}.api`),
    };
  };

  // Act
  const first = await layers();
  const second = await layers();

  // Assert
  assert.notDeepEqual(first.own, second.own);
  assert.deepEqual([first.kept, second.kept], [first.own, second.own]);
});

test('a kept image that cannot be built does not fail the start', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  await using cli = await recordingCli({ refuseKept: true });
  await using shop = await app(
    { services: { api: { build: '.' } } },
    { Dockerfile: DOCKERFILE, version: 'one' },
  );
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: cli.environment,
    clock: globalThis,
    name: kept.name,
    files: [shop.file],
  });

  // Act
  await using _stack = await stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );

  // Assert
  const [api] = await scene.containers();
  assert.equal(await readVersion(scene.docker, api?.id), 'one');
  assert.deepEqual(await cli.builds(), ['kept', 'own']);
  assert.deepEqual(await kept.tags(), []);
});

test('a build that fails runs once', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  await using cli = await recordingCli();
  await using shop = await app(
    { services: { api: { build: '.' } } },
    { Dockerfile: `FROM ${IMAGE}\nRUN exit 7\n` },
  );
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: cli.environment,
    clock: globalThis,
    name: kept.name,
    files: [shop.file],
  });

  // Act
  const starting = stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );

  // Assert
  await assert.rejects(starting, ComposeCommandError);
  assert.equal((await cli.builds()).length, 1);
});

test('a SIGKILL of the process leaves only the kept image of each built service', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  await using shop = await app(
    {
      services: { api: { build: '.', volumes: ['data:/data'] } },
      volumes: { data: {} },
    },
    { Dockerfile: DOCKERFILE, version: 'one' },
  );
  await using process = await stackProcess(shop, scene.labels, t.signal, {
    name: kept.name,
  });
  await process.start();
  assert.equal(
    (await scene.left()).length,
    4,
    'a service, the ingress, a network and a volume',
  );
  assert.equal((await scene.images()).length, 1);

  // Act
  await process.kill();

  // Assert
  await gone(scene, t.signal);
  assert.deepEqual(await kept.tags(), [`compose-stack-kept:${kept.name}.api`]);
});

test('a killed process leaves no value of a variable on the disk', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      api: {
        image: IMAGE,
        command: ['sleep', '3600'],
        environment: { TOKEN: '${TOKEN:?}' },
      },
    },
  });
  await using process = await stackProcess(shop, scene.labels, t.signal, {
    variables: { TOKEN: 'a-value-to-find' },
  });
  await process.start();

  // Act
  await process.kill();

  // Assert
  const left = await contents(process.temporary);
  // The file that names the variables shows that this is where the process writes.
  assert.ok(left.some((content) => content.includes('TOKEN=')));
  assert.ok(left.every((content) => !content.includes('a-value-to-find')));
  await gone(scene, t.signal);
});

test(
  'a SIGKILL during the build leaves no container, network, volume or image, and no value of a variable on the disk',
  { skip: skipRemote },
  async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using kept = keptImages(scene.docker);
    await using gate = await buildGate();
    await using shop = await app(
      {
        services: {
          api: {
            build: '.',
            environment: { TOKEN: '${TOKEN:?}' },
            volumes: ['data:/data'],
          },
        },
        volumes: { data: {} },
      },
      { Dockerfile: `${DOCKERFILE}${gate.step}\n`, version: 'one' },
    );
    await using process = await stackProcess(shop, scene.labels, t.signal, {
      name: kept.name,
      variables: { TOKEN: 'a-value-to-find' },
    });
    process.begin();
    await gate.untilAsked(t.signal);

    // Act
    await process.kill();

    // Assert
    await gate.untilLeft(t.signal);
    await gone(scene, t.signal);
    const left = await contents(process.temporary);
    assert.ok(left.some((content) => content.includes('TOKEN=')));
    assert.ok(left.every((content) => !content.includes('a-value-to-find')));
  },
);

test('a SIGKILL while a service gets ready leaves only the kept image, and no value of a variable on the disk', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  await using shop = await app(
    {
      services: {
        stuck: {
          build: '.',
          environment: { TOKEN: '${TOKEN:?}' },
          healthcheck: {
            test: ['CMD', 'false'],
            interval: '1s',
            start_period: '1h',
          },
          volumes: ['data:/data'],
        },
      },
      volumes: { data: {} },
    },
    { Dockerfile: DOCKERFILE, version: 'one' },
  );
  await using process = await stackProcess(shop, scene.labels, t.signal, {
    name: kept.name,
    variables: { TOKEN: 'a-value-to-find' },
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
    process.begin();
    await events.find(() => true);
    assert.equal(
      (await scene.left()).length,
      4,
      'a service, the ingress, a network and a volume',
    );
    assert.equal((await scene.images()).length, 1);

    // Act
    await process.kill();

    // Assert
    await gone(scene, t.signal);
    assert.deepEqual(await kept.tags(), [
      `compose-stack-kept:${kept.name}.stuck`,
    ]);
    const left = await contents(process.temporary);
    assert.ok(left.some((content) => content.includes('TOKEN=')));
    assert.ok(left.every((content) => !content.includes('a-value-to-find')));
  } finally {
    events.destroy();
  }
});

test('a service runs the image that another service builds, by the name that the files give it', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  await using shop = await app(
    {
      services: {
        api: { build: '.', image: 'compose-stack-test-shared' },
        migrate: { image: 'compose-stack-test-shared' },
      },
    },
    { Dockerfile: DOCKERFILE, version: 'one' },
  );
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: kept.name,
    files: [shop.file],
  });

  // Act
  await using _stack = await stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );

  // Assert
  const images = (await scene.containers()).map(({ image }) => image);
  assert.equal(images.length, 2);
  assert.equal(new Set(images).size, 1, images.join('\n'));
});

test(
  'all starts of a ComposeStack share one build, those at the same time and one that starts later',
  { skip: skipRemote },
  async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using kept = keptImages(scene.docker);
    await using gate = await buildGate();
    await using cli = await recordingCli();
    // Each start gives another argument, which is in the URL. So BuildKit cannot run the steps of two builds once.
    await using shop = await app(
      {
        services: {
          api: {
            build: {
              context: '.',
              args: { STARTED_BY: '${STARTED_BY}' },
            },
          },
        },
      },
      {
        Dockerfile: [
          `FROM ${IMAGE}`,
          'ARG STARTED_BY',
          `ADD ${gate.url}/\${STARTED_BY} /gate`,
          'RUN echo "$STARTED_BY" > /version',
          'CMD ["sleep", "3600"]',
        ].join('\n'),
      },
    );
    const stacks = new ComposeStack({
      owner: scene.owner,
      environment: cli.environment,
      clock: globalThis,
      name: kept.name,
      files: [shop.file],
    });
    const start = (STARTED_BY: string) =>
      stacks.start(
        { logDirectory: shop.logDirectory, variables: { STARTED_BY } },
        { signal: t.signal },
      );

    // Act
    const starting = Promise.all([start('first'), start('second')]);
    await gate.untilAsked(t.signal);
    gate.open();
    const [first, second] = await starting;
    await using _first = first;
    await using _second = second;
    await using _third = await start('third');

    // Assert
    const versions = await Promise.all(
      (await scene.containers()).map(({ id }) => readVersion(scene.docker, id)),
    );
    assert.equal(versions.length, 3);
    assert.equal(new Set(versions).size, 1, versions.join(''));
    assert.deepEqual(await cli.builds(), ['kept', 'own']);
  },
);

test('a build that fails rejects each start that waited for it, and the next start builds again', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using kept = keptImages(scene.docker);
  await using shop = await app(
    { services: { api: { build: '.' } } },
    { Dockerfile: DOCKERFILE },
  );
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: kept.name,
    files: [shop.file],
  });

  // Act
  const failed = await Promise.allSettled([
    stacks.start({ logDirectory: shop.logDirectory }, { signal: t.signal }),
    stacks.start({ logDirectory: shop.logDirectory }, { signal: t.signal }),
  ]);
  const left = await scene.left();
  await writeFile(join(shop.path, 'version'), 'one');
  await using _stack = await stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );

  // Assert
  assert.deepEqual(
    failed.map(
      (start) =>
        start.status === 'rejected' &&
        start.reason instanceof ComposeCommandError &&
        /version/.test(start.reason.stderr),
    ),
    [true, true],
    failed.map((start) => JSON.stringify(start)).join('\n'),
  );
  assert.deepEqual(left, []);
  const [api] = await scene.containers();
  assert.equal(await readVersion(scene.docker, api?.id), 'one');
});

test(
  'an abort during the build rejects that start alone, and the build ends with the last start that waits for it',
  { skip: skipRemote },
  async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using kept = keptImages(scene.docker);
    await using gate = await buildGate();
    await using shop = await app(
      { services: { api: { build: '.' } } },
      { Dockerfile: `${DOCKERFILE}${gate.step}\n`, version: 'one' },
    );
    const stacks = new ComposeStack({
      owner: scene.owner,
      environment: process.env,
      clock: globalThis,
      name: kept.name,
      files: [shop.file],
    });
    const aborts = [new AbortController(), new AbortController()] as const;
    const starts = aborts.map(({ signal }) =>
      stacks.start({ logDirectory: shop.logDirectory }, { signal }),
    );
    const outcomes = starts.map((start) =>
      start.then(
        () => 'started',
        (error: unknown) => error,
      ),
    );
    await gate.untilAsked(t.signal);

    // Act
    aborts[0].abort('the first leaves');
    const first = await outcomes[0];
    aborts[1].abort('the second leaves');
    const second = await outcomes[1];

    // Assert
    assert.deepEqual(
      [first, second],
      ['the first leaves', 'the second leaves'],
    );
    await gate.untilLeft(t.signal);
    assert.deepEqual([...(await scene.left()), ...(await scene.images())], []);
  },
);

test(
  'an abort of one start during the build leaves the other start, which waits for the same build, to succeed',
  { skip: skipRemote },
  async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using kept = keptImages(scene.docker);
    await using gate = await buildGate();
    await using shop = await app(
      { services: { api: { build: '.' } } },
      { Dockerfile: `${DOCKERFILE}${gate.step}\n`, version: 'one' },
    );
    const stacks = new ComposeStack({
      owner: scene.owner,
      environment: process.env,
      clock: globalThis,
      name: kept.name,
      files: [shop.file],
    });
    const abort = new AbortController();
    const outcomes = Promise.allSettled([
      stacks
        .start({ logDirectory: shop.logDirectory }, { signal: abort.signal })
        .finally(() => gate.open()),
      stacks.start({ logDirectory: shop.logDirectory }, { signal: t.signal }),
    ]);
    await gate.untilAsked(t.signal);

    // Act
    abort.abort('the first leaves');
    const [first, second] = await outcomes;

    // Assert
    assert.deepEqual(first, {
      status: 'rejected',
      reason: 'the first leaves',
    });
    if (second.status === 'rejected')
      throw new Error('the second start rejected', { cause: second.reason });
    await using _stack = second.value;
    const [api, ...others] = await scene.containers();
    assert.deepEqual(others, []);
    assert.equal(await readVersion(scene.docker, api?.id), 'one');
  },
);

test(
  'the last start that leaves a build rejects only when the build has ended',
  { skip: skipRemote },
  async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using kept = keptImages(scene.docker);
    await using gate = await buildGate();
    await using shop = await app(
      { services: { api: { build: '.' } } },
      { Dockerfile: `${DOCKERFILE}${gate.step}\n`, version: 'one' },
    );
    await using process = await stackProcess(shop, scene.labels, t.signal, {
      name: kept.name,
    });
    process.begin();
    await gate.untilAsked(t.signal);
    assert.notDeepEqual(await readdir(process.temporary), []);

    // Act
    const { temporary } = await process.abort();

    // Assert: the build has a directory of its own until its CLI ends.
    assert.deepEqual(temporary, []);
  },
);
