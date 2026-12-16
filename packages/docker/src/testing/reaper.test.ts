import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { Command } from '@zukhruf/process';

import { IMAGE, TEST_LABEL, connect } from './engine.ts';
import { holdReaper, processRun, reaperName } from './reaper.ts';
import { inheritedEnvironment } from './scenario.ts';

/** The image that a test tags: other names share it, so the reaper must leave it. */
const SHARED = 'hello-world:latest';

/** What a test process made with the values of its run, from the line it prints: its run, then each object. */
function madeOn(line: string) {
  const [run, container, network, volume, image, tag, ...rest] =
    line.split(' ');
  assert.ok(
    run !== undefined &&
      container !== undefined &&
      network !== undefined &&
      volume !== undefined &&
      image !== undefined &&
      tag !== undefined &&
      rest.length === 0,
    `the test process printed: ${line}`,
  );
  return { run, container, network, volume, image, tag };
}

/**
 * A test process: it holds the reaper of its run, then makes a started
 * container, a network, a volume and a built image, each labelled with a value
 * of its run, and a tag of SHARED named after that value, as the tests of this
 * package do. It prints what it made and lives until it is killed.
 */
const TEST_PROCESS = `
import { randomUUID } from 'node:crypto';
import { Docker } from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};
import { IMAGE, TEST_LABEL } from ${JSON.stringify(new URL('engine.ts', import.meta.url).href)};
import { holdReaper, processRun } from ${JSON.stringify(new URL('reaper.ts', import.meta.url).href)};
const docker = await Docker.connect({ clock: globalThis, environment: process.env });
await holdReaper(new AbortController().signal);
const value = processRun + '-' + randomUUID();
const Labels = { [TEST_LABEL]: value };
const container = await docker.containers.create({ Image: IMAGE, Cmd: ['sleep', '3600'], Labels });
await container.start();
const network = await docker.networks.create({ Name: 'zukhruf-test-' + value, Labels });
const volume = await docker.volumes.create({ Labels });
const { ID: image } = await docker.images.build({ files: [{ path: 'Dockerfile', data: 'FROM ${SHARED}\\n' }] }, { labels: Labels });
const tag = 'zukhruf-test-' + value + ':tag';
await docker.images.tag(${JSON.stringify(SHARED)}, tag);
console.log([processRun, container.id, network.id, volume.name, image, tag].join(' '));
process.stdin.resume();
`;

test('a test process killed with SIGKILL leaves no container, network, volume, built image or tag of its run, while the image it tagged and the objects of a live process stay', async (t) => {
  // Arrange
  await using docker = await connect(IMAGE, t.signal);
  if ((await docker.images.inspect(SHARED, { signal: t.signal })) === undefined)
    await docker.images.pull(SHARED, { signal: t.signal });
  await holdReaper(t.signal);
  const value = `${processRun}-${randomUUID()}`;
  const Labels = { [TEST_LABEL]: value };
  const ownTag = `zukhruf-test-${value}:tag`;
  await using cleanup = new AsyncDisposableStack();
  const ownContainer = await docker.containers.create({
    Image: IMAGE,
    Cmd: ['sleep', '3600'],
    Labels,
  });
  cleanup.defer(() => ownContainer.remove({ force: true, v: true }));
  await ownContainer.start({ signal: t.signal });
  const ownNetwork = await docker.networks.create({
    Name: `zukhruf-test-${value}`,
    Labels,
  });
  cleanup.defer(() => ownNetwork.remove());
  const ownVolume = await docker.volumes.create({ Labels });
  cleanup.defer(() => ownVolume.remove({ force: true }));
  await docker.images.tag(SHARED, ownTag, { signal: t.signal });
  cleanup.defer(() => docker.images.remove(ownTag));
  const child = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', TEST_PROCESS],
    {
      name: 'the test process',
      env: inheritedEnvironment(),
      clock: globalThis,
    },
  ).start({ stderr: 'inherit', signal: t.signal });
  cleanup.use(child);
  const printed = await child.lines()[Symbol.asyncIterator]().next();
  assert.equal(printed.done, false, 'the test process printed what it made');
  const made = madeOn(printed.value);
  cleanup.defer(async () => {
    await (
      await docker.containers.find(made.container)
    )?.remove({
      force: true,
      v: true,
    });
    await (await docker.networks.find(made.network))?.remove();
    await (await docker.volumes.find(made.volume))?.remove({ force: true });
    await docker.images.remove(made.image, { force: true });
    await docker.images.remove(made.tag);
    await (
      await docker.containers.find(reaperName(made.run))
    )?.remove({ force: true });
  });
  const reaper = await docker.containers.find(reaperName(made.run), {
    signal: t.signal,
  });
  assert.ok(reaper, 'the test process holds a reaper of its run');
  const removed = reaper.wait({ condition: 'removed', signal: t.signal });

  // Act
  child.signal('SIGKILL');
  await child.ended;
  await removed;

  // Assert
  const exists = async (find: Promise<unknown>) => (await find) !== undefined;
  assert.deepEqual(
    {
      container: await exists(docker.containers.find(made.container)),
      network: await exists(docker.networks.find(made.network)),
      volume: await exists(docker.volumes.find(made.volume)),
      image: await exists(docker.images.inspect(made.image)),
      tag: await exists(docker.images.inspect(made.tag)),
      shared: await exists(docker.images.inspect(SHARED)),
      ownContainer: await exists(docker.containers.find(ownContainer.id)),
      ownNetwork: await exists(docker.networks.find(ownNetwork.id)),
      ownVolume: await exists(docker.volumes.find(ownVolume.name)),
      ownTag: await exists(docker.images.inspect(ownTag)),
    },
    {
      container: false,
      network: false,
      volume: false,
      image: false,
      tag: false,
      shared: true,
      ownContainer: true,
      ownNetwork: true,
      ownVolume: true,
      ownTag: true,
    },
  );
});
