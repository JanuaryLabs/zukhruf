import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { poll } from '@zukhruf/async';
import { Command } from '@zukhruf/process';

import type { EngineApi } from '../index.ts';
import { LEASE_IMAGE } from './engine-lease.ts';
import { IMAGE, TEST_LABEL, connect } from './engine.ts';
import { holdReaper, processRun, reaperName } from './reaper.ts';
import { inheritedEnvironment } from './scenario.ts';

/** The image that a test tags: other names share it, so the reaper must leave it. */
const SHARED = 'hello-world:latest';

/** What a test process made with the values of its run, from the line it prints: its run, then each object. */
function madeOn(line: string) {
  const [run, container, network, volume, image, tag, ...rest] =
    line.split(' ');
  if (
    run === undefined ||
    container === undefined ||
    network === undefined ||
    volume === undefined ||
    image === undefined ||
    tag === undefined ||
    rest.length > 0
  )
    throw new Error(`the test process printed: ${line}`);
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

/**
 * The `date` of a reaper, as a clock that the test sets. The time stands at
 * the create of `young`, so the ages of the leases do not grow while the
 * reaper runs. In whole seconds, `young` was created 31 s before that time,
 * and `abandoned` 32 s: the reaper counts 1 s less, so `young` is exactly at
 * the lease patience of 30 s and `abandoned` is past it. Each other lease
 * keeps its create time: the time is not ahead of the engine's, so no lease of
 * another process gets older than it is.
 */
const leaseClock = ({
  abandoned,
  young,
}: {
  abandoned: number;
  young: number;
}) => `#!/bin/sh
[ "$*" = '-u +%s' ] && { echo ${young}; exit; }
time=$(busybox date "$@") || exit
case "$time" in
  ${abandoned}) echo ${young - 32} ;;
  ${young}) echo ${young - 31} ;;
  *) echo "$time" ;;
esac
`;

test('the reaper of a killed test process removes each creator lease, of any run, that stayed created for longer than the lease patience, and keeps a younger one (#7238)', async (t) => {
  // Arrange
  await using docker = await connect(IMAGE, t.signal);
  if (
    (await docker.images.inspect(LEASE_IMAGE, { signal: t.signal })) ===
    undefined
  )
    await docker.images.pull(LEASE_IMAGE, { signal: t.signal });
  await using cleanup = new AsyncDisposableStack();
  // A creator lease as EngineLease.take creates it, whose process died
  // before its start: no reaper of its run ever comes.
  const lease = async () => {
    const created = await docker.containers.create({
      Image: LEASE_IMAGE,
      Cmd: ['cat'],
      OpenStdin: true,
      StdinOnce: true,
      Labels: { 'dev.zukhruf.docker.reaper.creator': randomUUID() },
      HostConfig: { AutoRemove: true },
    });
    cleanup.defer(async () => {
      await (await docker.containers.find(created.id))?.remove({ force: true });
    });
    return created;
  };
  const abandoned = await lease();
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
  /** The second of the engine's clock in which it created a lease, as the list of the reaper gives it. */
  const createdAt = async ({ id }: { id: string }) => {
    const [listed] = await docker.containers.list({
      all: true,
      filters: { id: [id] },
      signal: t.signal,
    });
    if (listed?.Created === undefined)
      throw new Error('the engine does not list the lease');
    return listed.Created;
  };
  const abandonedAt = await createdAt(abandoned);
  // The clock of the reaper tells the two leases apart by their seconds.
  await poll(
    async () => {
      const { SystemTime } = await docker.info({ signal: t.signal });
      return Date.parse(SystemTime ?? '') >= (abandonedAt + 1) * 1000
        ? true
        : undefined;
    },
    { interval: 50, signal: t.signal, clock: globalThis },
  );
  const young = await lease();
  await reaper.writeFiles(
    [
      {
        path: '/bin/date',
        data: leaseClock({
          abandoned: abandonedAt,
          young: await createdAt(young),
        }),
        mode: 0o755,
      },
    ],
    { signal: t.signal },
  );

  // Act
  child.signal('SIGKILL');
  await child.ended;
  await removed;

  // Assert
  const exists = async (id: string) =>
    (await docker.containers.find(id)) !== undefined;
  assert.deepEqual(
    { abandoned: await exists(abandoned.id), young: await exists(young.id) },
    { abandoned: false, young: true },
  );
});

test('a test process whose reaper is removed under its hold holds a new reaper of its run with no call of its own, and that reaper removes its objects once it is killed', async (t) => {
  // Arrange
  await using docker = await connect(IMAGE, t.signal);
  if ((await docker.images.inspect(SHARED, { signal: t.signal })) === undefined)
    await docker.images.pull(SHARED, { signal: t.signal });
  await using cleanup = new AsyncDisposableStack();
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
  const name = reaperName(made.run);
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
    await (await docker.containers.find(name))?.remove({ force: true });
  });
  const first = await docker.containers.find(name, { signal: t.signal });
  assert.ok(first, 'the test process holds a reaper of its run');
  const events = await docker.watch({
    filters: { container: [name] },
    signal: t.signal,
  });
  cleanup.defer(() => {
    events.destroy();
  });

  // Act
  await first.remove({ force: true });
  // One iterator for both waits: find() would end the stream after the first.
  const pending: AsyncIterator<EngineApi.EventMessage> =
    events[Symbol.asyncIterator]();
  const next = async (
    wanted: (event: EngineApi.EventMessage) => boolean,
  ): Promise<EngineApi.EventMessage | undefined> => {
    for (;;) {
      const event = await pending.next();
      if (event.done === true) return undefined;
      if (wanted(event.value)) return event.value;
    }
  };
  const started = await next(
    (event) => event.Action === 'start' && event.Actor?.ID !== first.id,
  );
  const second = started?.Actor?.ID;
  if (second === undefined) throw new Error('no new reaper of the run started');
  const held = await next(
    (event) =>
      event.Actor?.ID === second &&
      event.Action?.startsWith('exec_start') === true,
  );
  assert.ok(held, 'the test process asked the new reaper for a hold');
  const reaper = await docker.containers.find(second, { signal: t.signal });
  assert.ok(reaper, 'the new reaper of the run is on the engine');
  const removed = reaper.wait({ condition: 'removed', signal: t.signal });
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
    },
    {
      container: false,
      network: false,
      volume: false,
      image: false,
      tag: false,
      shared: true,
    },
  );
});
