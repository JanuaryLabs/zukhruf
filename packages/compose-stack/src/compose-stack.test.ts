import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import { ComposeCommandError, ComposeStack } from './index.ts';
import { app } from './testing/app.ts';
import { ECHO_CONFIGS, echoService } from './testing/echo-service.ts';
import { IMAGE, engine } from './testing/engine.ts';

const SLEEP = { image: IMAGE, command: ['sleep', '3600'] };

test('a stack runs each service in a project of its own, with the labels of the owner, on one internal /26 alone and with no port on the host', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      web: {
        ...SLEEP,
        ports: ['8080:80'],
        container_name: 'compose-stack-test-web',
        labels: ['app.role=web'],
        networks: ['front'],
        volumes: ['data:/data'],
      },
      worker: SLEEP,
    },
    networks: { front: {} },
    volumes: { data: {} },
  });
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  });

  // Act
  await using _stack = await stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );

  // Assert
  const ownerLabels = Object.entries(await scene.owner.labels());
  const containers = await scene.containers();
  assert.deepEqual(containers.map(({ service }) => service).toSorted(), [
    'web',
    'worker',
  ]);
  const project = containers[0]?.project ?? '';
  assert.match(project, /^shop-[0-9a-f]{8}$/);
  const [own, ...others] = await scene.networks();
  assert.equal(own?.project, project);
  assert.deepEqual(others, []);
  for (const { id, service } of containers) {
    const { State, NetworkSettings, HostConfig, Config, Name } =
      (await scene.docker.containers.inspect(id)) ?? {};
    assert.equal(State?.Running, true);
    assert.deepEqual(Object.keys(NetworkSettings?.Networks ?? {}), [own.name]);
    assert.deepEqual(HostConfig?.PortBindings ?? {}, {});
    assert.equal(Name, `/${project}-${service}-1`);
    for (const [key, value] of ownerLabels)
      assert.equal(Config?.Labels?.[key], value);
    if (service === 'web') assert.equal(Config?.Labels?.['app.role'], 'web');
  }
  const network = await (await scene.docker.networks.find(own.name))?.inspect();
  assert.equal(network?.Internal, true);
  assert.match(
    network.IPAM?.Config?.[0]?.Subnet ?? '',
    /^10\.237\.\d+\.(0|64|128|192)\/26$/,
  );
  assert.deepEqual(await scene.volumes(), [`${project}_data`]);
  const volume = await (
    await scene.docker.volumes.find(`${project}_data`)
  )?.inspect();
  for (const [key, value] of ownerLabels) {
    assert.equal(network.Labels?.[key], value);
    assert.equal(volume?.Labels?.[key], value);
  }
});

test('two starts at once give two stacks with nothing in common, also when the files name the volume, and the disposal of one leaves the other', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: { web: { ...SLEEP, volumes: ['data:/data'] } },
    volumes: { data: { name: 'compose-stack-test-data' } },
  });
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  });

  // Act
  const [first, second] = await Promise.all([
    stacks.start({ logDirectory: shop.logDirectory }, { signal: t.signal }),
    stacks.start({ logDirectory: shop.logDirectory }, { signal: t.signal }),
  ]);
  await using _first = first;
  await using _second = second;

  // Assert
  const projects = (await scene.containers()).map(({ project }) => project);
  assert.equal(new Set(projects).size, 2);
  assert.deepEqual(
    (await scene.volumes()).toSorted(),
    projects.map((project) => `${project}_data`).toSorted(),
  );
  assert.deepEqual(
    (await scene.networks()).map(({ project }) => project).toSorted(),
    projects.toSorted(),
  );

  await first[Symbol.asyncDispose]();

  const [left, ...others] = await scene.containers();
  assert.deepEqual(others, []);
  assert.deepEqual(await scene.volumes(), [`${String(left?.project)}_data`]);
  assert.deepEqual(
    (await scene.networks()).map(({ project }) => project),
    [left?.project],
  );
});

test('an external volume keeps its name, and is still there after the disposal', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using volume = await scene.docker.volumes.create({
    Name: `compose-stack-test-${crypto.randomUUID()}`,
    Labels: scene.labels,
  });
  await using shop = await app({
    services: { web: { ...SLEEP, volumes: ['data:/data'] } },
    volumes: { data: { external: true, name: volume.name } },
  });
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  });

  // Act
  const stack = await stacks.start(
    { logDirectory: shop.logDirectory },
    { signal: t.signal },
  );

  // Assert
  const [web] = await scene.containers();
  const container = await scene.docker.containers.inspect(web?.id ?? '');
  assert.deepEqual(
    container?.Mounts?.map(({ Name }) => Name),
    [volume.name],
  );

  await stack[Symbol.asyncDispose]();

  assert.deepEqual(await scene.left(), []);
  assert.notEqual(await scene.docker.volumes.find(volume.name), undefined);
});

test('a service starts without a dependency that is not required and whose profile is off', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      app: {
        ...echoService([8080]),
        profiles: ['app'],
        ports: ['8080'],
        depends_on: { db: { condition: 'service_started', required: false } },
      },
      db: { ...SLEEP, profiles: ['db'] },
    },
    configs: ECHO_CONFIGS,
  });
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  });

  // Act
  await using stack = await stacks.start(
    {
      logDirectory: shop.logDirectory,
      start: ['app'],
      variables: { COMPOSE_PROFILES: 'app' },
    },
    { signal: t.signal },
  );

  // Assert
  const response = await stack.fetch('http://app:8080/', { signal: t.signal });
  assert.equal(response.status, 200);
  assert.deepEqual(
    (await scene.containers()).map(({ service }) => service),
    ['app'],
  );
});

test('a variable reaches the files character for character, and neither a .env file, the environment that the caller gives nor the one of the process does', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app(
    {
      services: {
        web: {
          ...SLEEP,
          environment: {
            FROM_DOTENV: '${FROM_DOTENV:-unset}',
            FROM_ENVIRONMENT: '${FROM_ENVIRONMENT:-unset}',
            HOME: '${HOME:-unset}',
            GREETING: '${GREETING:?GREETING is required}',
          },
          secrets: ['greeting'],
        },
      },
      secrets: { greeting: { environment: 'GREETING' } },
    },
    { '.env': 'FROM_DOTENV=leaked\nGREETING=from-dotenv\n' },
  );
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: { ...process.env, FROM_ENVIRONMENT: 'leaked' },
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  });
  assert.notEqual(
    process.env['HOME'] ?? '',
    '',
    'the process has the variable HOME',
  );
  const greeting = `it's "quoted", $HOME, \${PATH}, back\\slash\\n,\nand a second line`;

  // Act
  await using _stack = await stacks.start(
    { logDirectory: shop.logDirectory, variables: { GREETING: greeting } },
    { signal: t.signal },
  );

  // Assert
  const [web] = await scene.containers();
  const container = await scene.docker.containers.find(web?.id ?? '');
  const environment = (await container?.inspect())?.Config?.Env ?? [];
  assert.ok(environment.includes('FROM_DOTENV=unset'), environment.join('\n'));
  assert.ok(environment.includes('FROM_ENVIRONMENT=unset'));
  assert.ok(environment.includes('HOME=unset'), environment.join('\n'));
  assert.ok(environment.includes(`GREETING=${greeting}`));
  const secret = await container?.exec(
    { Cmd: ['cat', '/run/secrets/greeting'] },
    { signal: t.signal },
  );
  assert.equal(secret?.output, greeting);
});

void test.each(
  [
    { name: 'PATH', why: 'the Docker CLI has its own' },
    { name: 'COMPOSE_PROJECT_NAME', why: 'Compose sets it' },
  ],
  ({ name, why }) =>
    test(`a variable with the name ${JSON.stringify(name)} rejects the start with a TypeError that names it, because ${why}`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using shop = await app({ services: { web: SLEEP } });
      const stacks = new ComposeStack({
        owner: scene.owner,
        environment: process.env,
        clock: globalThis,
        name: 'shop',
        files: [shop.file],
      });

      // Act
      const starting = stacks.start(
        {
          logDirectory: shop.logDirectory,
          variables: { GOOD: 'one', [name]: 'two' },
        },
        { signal: t.signal },
      );

      // Assert
      await assert.rejects(starting, (error) => {
        assert.ok(error instanceof TypeError, String(error));
        assert.ok(error.message.includes(JSON.stringify(name)), error.message);
        return true;
      });
      const [label] = Object.entries(scene.labels).map((pair) =>
        pair.join('='),
      );
      assert.deepEqual(
        await scene.docker.containers.list({
          all: true,
          filters: { label: [label ?? ''] },
        }),
        [],
        'not even the owner has started',
      );
    }),
);

test('a model that Compose refuses rejects the start with the ComposeCommandError of the create, also when the end of the stack fails on it too', async (t) => {
  // Arrange: a model that the real CLI refuses is a defect of this package, so a program in its place refuses each one.
  await using scene = await engine(t.signal);
  await using shop = await app(
    { services: { web: SLEEP } },
    {
      'bin/docker': `#!/bin/sh
PATH=\${PATH#*:}
case " $* " in
  *' -f - '*) echo 'service "web" is refused: invalid compose project' >&2; exit 15 ;;
  *) exec docker "$@" ;;
esac
`,
    },
  );
  const bin = join(shop.path, 'bin');
  await chmod(join(bin, 'docker'), 0o755);
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: {
      ...process.env,
      PATH: [bin, process.env['PATH']].join(delimiter),
    },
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
    assert.ok(error.args.includes('create'), error.message);
    assert.equal(error.exitCode, 15);
    assert.match(error.message, /service "web" is refused/);
    assert.ok(error.cause instanceof SuppressedError);
    assert.ok(error.cause.error instanceof ComposeCommandError);
    assert.ok(
      error.cause.error.args.includes('down'),
      error.cause.error.message,
    );
    return true;
  });
  assert.deepEqual(await scene.left(), []);
});

test('a create that the engine refuses rejects the start and leaves no container, network or volume', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      web: {
        ...SLEEP,
        cap_add: ['NOT_A_CAPABILITY'],
        volumes: ['data:/data'],
      },
    },
    volumes: { data: {} },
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
    assert.match(error.stderr, /NOT_A_CAPABILITY/);
    return true;
  });
  assert.deepEqual(await scene.left(), []);
});
