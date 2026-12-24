import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';

import { build } from 'esbuild';

import { describe } from '@zukhruf/parameterized-test';
import { DockerTestbed, forLogMessage } from '@zukhruf/testing/docker';

import { isRecord } from '../../shared/is-record.ts';

/**
 * Containers are platform setup that no operation of the stores exposes. Two
 * containers on one machine share its kernel and a volume, but each has its own
 * hostname and its own PID namespace.
 */
const image = 'node:lts-alpine';
const docker = new DockerTestbed({ environment: process.env });
type Container = Awaited<ReturnType<DockerTestbed['start']>>;
type OwnedVolume = Awaited<ReturnType<DockerTestbed['volume']>>;

/**
 * `source` with each module that it imports inlined: one script that a
 * container runs with Node.js alone. The image installs nothing, and a remote
 * engine has none of this machine's files, so the script carries its code.
 */
async function bundled(source: string): Promise<string> {
  const { outputFiles } = await build({
    stdin: { contents: source, resolveDir: import.meta.dirname, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    conditions: ['@zukhruf/source'],
    write: false,
    logLevel: 'silent',
  });
  const [script] = outputFiles;
  assert.ok(script, 'esbuild must give one script');
  return script.text;
}

const stores = ['LockFileStore', 'TicketQueueFileStore'] as const;

/** A fact on real I/O gets 10 s (c0682da4, #3476): the key of a killed holder reaches the waiter within it. */
const factTimeout = 10_000;

/**
 * How long a waiter asks while the holder is alive. It decides at its first
 * look, 10 ms in, so 2 s shows that it stays out without a fact's 10 s: a
 * waiter that gives up sooner still gets nothing.
 */
const busyWindow = 2_000;

/** Takes the key and keeps it until its container stops. */
const holderSource = (storeName: string) =>
  bundled(`
	import { Mutex } from '../../index.ts';
	import { ${storeName} } from './index.ts';
	setInterval(() => {}, 1000);
	await new Mutex(new ${storeName}('/locks', { clock: globalThis, pollInterval: 10 })).acquire('product:42', async (lease) => {
		console.log(JSON.stringify({ type: 'holding', pid: process.pid, token: String(lease.token) }));
		await new Promise(() => {});
	});
`);

/** Asks for the key once, gives up after `waitAtMost` ms, and prints what it got. */
const waiterSource = (storeName: string, waitAtMost: number) =>
  bundled(`
	import { Modes, Mutex } from '../../index.ts';
	import { ${storeName} } from './index.ts';
	const result = await new Mutex(new ${storeName}('/locks', { clock: globalThis, pollInterval: 10 })).acquire(
		'product:42',
		async (lease) => String(lease.token),
		{ mode: Modes.skipIfBusy({ waitAtMost: ${waitAtMost}, clock: globalThis }) },
	);
	console.log(JSON.stringify(result));
`);

interface ContainerOptions {
  /** The lock directory that the containers of one test share. */
  volume: OwnedVolume;
  hostname?: string;
  /** Passed to the command as `$SOURCE`, so a shell can start it. */
  source?: string;
}

/** The image and the shared lock directory, for one container. */
const placement = ({ volume, hostname, source }: ContainerOptions) => ({
  Image: image,
  ...(hostname === undefined ? {} : { Hostname: hostname }),
  ...(source === undefined ? {} : { Env: [`SOURCE=${source}`] }),
  HostConfig: {
    Binds: [`${volume.name}:/locks`],
  },
});

const startContainer = (options: ContainerOptions, ...command: string[]) =>
  docker.start({ ...placement(options), Cmd: command });

/** Waits until the holder in `container` prints that it holds the key. */
async function holdingIn(
  t: TestContext,
  container: Container,
): Promise<{ pid: number; token: string }> {
  await forLogMessage('"holding"')({ container }, t.signal);
  const { stdout } = await container.logs();
  const line = stdout
    .split('\n')
    .find((candidate) => candidate.includes('"holding"'));
  if (line === undefined) {
    throw new Error(`The holder in ${container.id} must take the key`);
  }
  const holding: unknown = JSON.parse(line);
  if (
    !isRecord(holding) ||
    typeof holding.pid !== 'number' ||
    typeof holding.token !== 'string'
  ) {
    throw new TypeError(`Not the message of a holder: ${line}`);
  }
  return { pid: holding.pid, token: holding.token };
}

type Grant = { acquired: false } | { acquired: true; value: string };

/** What a waiter got: the last line of its output. */
function lastGrant(output: string): Grant {
  const line = output.trimEnd().split('\n').at(-1) ?? '';
  const grant: unknown = JSON.parse(line);
  if (isRecord(grant) && grant.acquired === false) return { acquired: false };
  if (
    isRecord(grant) &&
    grant.acquired === true &&
    typeof grant.value === 'string'
  ) {
    return { acquired: true, value: grant.value };
  }
  throw new TypeError(`Not the result of a waiter: ${line}`);
}

/** Runs a waiter as the main process (PID 1) of a new container. */
async function waiterIn(
  options: ContainerOptions,
  storeName: string,
  waitAtMost: number,
): Promise<Grant> {
  const { stdout } = await docker.run({
    ...placement(options),
    Cmd: [
      'node',
      '--input-type=module',
      '--eval',
      await waiterSource(storeName, waitAtMost),
    ],
  });
  return lastGrant(stdout);
}

/** The waiter got the key, with a newer token than the holder it replaced. */
function assertTakenOver(
  waiter: Grant,
  held: { token: string },
  message: string,
) {
  assert.ok(waiter.acquired, message);
  assert.ok(
    BigInt(waiter.value) > BigInt(held.token),
    `The waiter's token ${waiter.value} must be newer than the holder's ${held.token}`,
  );
}

/** Every lock file in the volume with its owner record, for failure messages. */
const lockFiles = async (volume: OwnedVolume) =>
  (
    await docker.run({
      Image: image,
      HostConfig: { Binds: [`${volume.name}:/locks`] },
      Cmd: [
        'sh',
        '-c',
        'for f in /locks/*.lock; do echo "$f: $(cat "$f")"; done',
      ],
    })
  ).stdout;

void describe.each(stores, (storeName) =>
  describe(`${storeName} shared by containers on one machine`, () => {
    test('a waiter never takes the key of a holder that is alive in another container with the same hostname', async (t) => {
      // Arrange: the holder starts after 300 other processes, so its PID
      // number does not exist in a fresh container, where the waiter runs.
      await using volume = await docker.volume();
      await using holder = await startContainer(
        { volume, hostname: 'app', source: await holderSource(storeName) },
        'sh',
        '-c',
        'i=0; while [ $i -lt 300 ]; do /bin/true; i=$((i+1)); done; node --input-type=module --eval "$SOURCE"; true',
      );
      const held = await holdingIn(t, holder);
      const record = await lockFiles(volume);

      // Act: a second container with the same hostname asks for the key.
      const waiter = await waiterIn(
        { volume, hostname: 'app' },
        storeName,
        busyWindow,
      );

      // Assert: the holder is still inside its task, so the key is busy.
      assert.deepEqual(
        waiter,
        { acquired: false },
        `Two holders: PID ${held.pid} holds token ${held.token} in its own container, and the waiter took the key too. The lock file said ${record}`,
      );
    });

    test('a waiter gets the key of a holder that was killed in another container with its own hostname', async (t) => {
      // Arrange: each container keeps the hostname Docker gives it.
      await using volume = await docker.volume();
      await using holder = await startContainer(
        { volume },
        'node',
        '--input-type=module',
        '--eval',
        await holderSource(storeName),
      );
      const held = await holdingIn(t, holder);
      await holder.kill();
      const record = await lockFiles(volume);

      // Act
      const waiter = await waiterIn({ volume }, storeName, factTimeout);

      // Assert: nothing is left that could still use the key.
      assertTakenOver(
        waiter,
        held,
        `The holder's container is gone, yet its key stays held. The lock file says ${record}`,
      );
    });

    test('a waiter gets the key of a holder that was killed in another container with the same hostname', async (t) => {
      // Arrange: holder and waiter are each their container's main process, PID 1.
      await using volume = await docker.volume();
      await using holder = await startContainer(
        { volume, hostname: 'app' },
        'node',
        '--input-type=module',
        '--eval',
        await holderSource(storeName),
      );
      const held = await holdingIn(t, holder);
      await holder.kill();
      const record = await lockFiles(volume);

      // Act
      const waiter = await waiterIn(
        { volume, hostname: 'app' },
        storeName,
        factTimeout,
      );

      // Assert
      assertTakenOver(
        waiter,
        held,
        `The holder's container is gone, yet its key stays held. The lock file says ${record}`,
      );
    });

    test('a waiter gets the key of a holder that was killed in its own container', async (t) => {
      // Arrange: the container's shell starts the holder and reaps it when it
      // dies, so a dead holder leaves no zombie that still answers kill(pid, 0).
      await using volume = await docker.volume();
      await using box = await startContainer(
        { volume, hostname: 'app', source: await holderSource(storeName) },
        'sh',
        '-c',
        'node --input-type=module --eval "$SOURCE" & wait; sleep infinity',
      );
      const held = await holdingIn(t, box);
      await box.exec({ Cmd: ['kill', '-9', String(held.pid)] });

      // Act: the waiter runs in the same container, so it sees the holder's PID namespace.
      const { stdout: output } = await box.exec({
        Cmd: [
          'node',
          '--input-type=module',
          '--eval',
          await waiterSource(storeName, factTimeout),
        ],
      });

      // Assert: one PID namespace is the case the stores are built for.
      assertTakenOver(
        lastGrant(output),
        held,
        'A dead holder in the waiter’s own PID namespace must be evicted',
      );
    });
  }),
);
