import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DiskImage } from './disk-image.ts';
import { SystemdUnavailableError } from './errors.ts';
import type { Manager } from './manager.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import type { UnitFolder } from './unit-directory.ts';
import { UnitFiles } from './unit-files.ts';

/** The options of a machine whose `systemctl` is this shell script. */
async function standIn(script: string) {
  await using resources = new AsyncDisposableStack();
  const folder = resources.use(
    await new TemporaryFiles().directory('disk-image-', {
      files: { systemctl: `#!/bin/sh\n${script}\n` },
    }),
  );
  await chmod(join(folder.path, 'systemctl'), 0o755);
  const owned = resources.move();
  return {
    options: { env: { PATH: folder.path }, clock: globalThis },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

void test.each(
  [
    { says: 'no policy', policy: {}, passed: [] },
    {
      says: 'a policy',
      policy: { policy: 'root=verity+signed:swap=absent' },
      passed: ['--image-policy=root=verity+signed:swap=absent'],
    },
    {
      says: 'an empty policy',
      policy: { policy: '' },
      passed: ['--image-policy='],
    },
  ],
  ({ says, policy, passed }) =>
    test(`systemctl gets the image as one argument before the verb, with ${says}`, async () => {
      // Arrange
      await using machine = await standIn(String.raw`printf '%s\n' "$@"`);
      const image = new DiskImage('/srv/my image:$1%n.raw', {
        ...machine.options,
        ...policy,
      });

      // Act
      const stdout = await image.systemctl(['is-enabled', '--', '-.mount']);

      // Assert
      assert.deepEqual(stdout.trimEnd().split('\n'), [
        '--image=/srv/my image:$1%n.raw',
        ...passed,
        '--no-ask-password',
        '--no-pager',
        'is-enabled',
        '--',
        '-.mount',
      ]);
    }),
);

void test('UnitFiles reads the answer of an image that comes with exit code 1', async () => {
  // Arrange
  await using machine = await standIn('echo disabled; exit 1');
  const files = new UnitFiles(new DiskImage('/srv/a.raw', machine.options));

  // Act
  const state = await files.state('a.service');

  // Assert
  assert.equal(state, 'disabled');
});

void test('a refusal in an image is a ProgramFailedError with the words of systemctl, and no manager is asked', async () => {
  // Arrange
  const words =
    'Failed to set up loopback device for /srv/a: Access denied.raw';
  await using machine = await standIn(
    `[ "$4" = start ] || exit 9; echo '${words}' >&2; exit 1`,
  );
  const image = new DiskImage('/srv/a: Access denied.raw', machine.options);

  // Act
  const start = image.systemctl(['start', '--', 'a.service']);

  // Assert
  await assert.rejects(start, {
    name: 'ProgramFailedError',
    exitCode: 1,
    stderr: `${words}\n`,
  });
});

void test('no systemctl on the PATH is a SystemdUnavailableError', async () => {
  // Arrange
  const image = new DiskImage('/srv/a.raw', {
    env: { PATH: '/nowhere' },
    clock: globalThis,
  });

  // Act
  const enabled = image.systemctl(['is-enabled', '--', 'a.service']);

  // Assert
  await assert.rejects(enabled, SystemdUnavailableError);
});

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`with no loop device each verb rejects with the words of systemctl, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    const module = `
      import assert from 'node:assert/strict';
      import { mkdtemp, writeFile } from 'node:fs/promises';
      import { DiskImage, ProgramFailedError, UnitFiles } from '@zukhruf/systemd';
      const options = { env: process.env, clock: globalThis };
      const path = (await mkdtemp('/tmp/image-')) + '/my image.raw';
      await writeFile(path, Buffer.alloc(1024 * 1024));
      const says = (words) => (error) => {
        assert.ok(error instanceof ProgramFailedError, error);
        assert.equal(error.exitCode, 1);
        assert.match(error.stderr, words);
        return true;
      };
      const files = new UnitFiles(new DiskImage(path, options));
      await assert.rejects(files.state('a.service'), says(/^Failed to set up loopback device/));
      await assert.rejects(files.enable(['a.service']), says(/^Failed to set up loopback device/));
      const refused = new UnitFiles(new DiskImage(path, { ...options, policy: 'junk=x' }));
      await assert.rejects(refused.state('a.service'), says(/^Unknown partition type in image policy: junk=x/));
    `;

    // Act and assert
    await runProgram(machine, ROOT, module);
    await runProgram(machine, RUNNER, module);
  }),
);

void test('an image is no manager and no folder, and a relative path does not compile', () => {
  const isManager: DiskImage extends Manager ? true : false = false;
  const isFolder: DiskImage extends UnitFolder<'any'> ? true : false = false;
  const refused = () =>
    // @ts-expect-error systemctl reads a relative path from the folder of the process.
    new DiskImage('a.raw', { env: {}, clock: globalThis });
  assert.deepEqual(
    [isManager, isFolder, typeof refused],
    [false, false, 'function'],
  );
});
