import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { glob, readFile, realpath } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join, posix, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { z } from 'zod';

import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';

const Manifest = z.object({
  name: z.string(),
  dependencies: z.record(z.string(), z.string()).optional(),
});

const NODE =
  'node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e';

/** What the machine is built on: an image, and the archive of its packages on one day. */
interface Distribution {
  base: string;
  archive: string;
}

const DEBIAN: Distribution = {
  base: 'debian:unstable-20261218-slim@sha256:bfa72ea23abe7a4b3cff4b8bd23e73eada99b22113b39d39b3b10f68620eccb5',
  archive: 'http://snapshot.debian.org/archive/debian/20261218T000000Z',
};

const UBUNTU: Distribution = {
  base: 'ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd',
  archive: 'https://snapshot.ubuntu.com/ubuntu/20261218T000000Z',
};

/**
 * Builds the machine of the tests on a distribution, once for an engine, and
 * gives its tag. The tag names what the image is built from, so a change of
 * the Dockerfile builds a new one.
 */
async function machineImage(
  testbed: DockerTestbed,
  { base, archive }: Distribution,
  signal: AbortSignal,
): Promise<string> {
  const dockerfile = await readFile(
    join(import.meta.dirname, 'testing/Dockerfile'),
    'utf8',
  );
  const buildargs = { BASE: base, ARCHIVE: archive, NODE };
  const content = hash('sha256', JSON.stringify([dockerfile, buildargs]));
  const tag = `zukhruf-systemd:${content.slice(0, 12)}`;
  await testbed.image(
    tag,
    async (docker, cancel) => {
      await docker.images.pull(base, cancel);
      await docker.images.pull(NODE, cancel);
      await docker.images.build(
        { files: [{ path: 'Dockerfile', data: dockerfile }] },
        { ...cancel, t: tag, buildargs },
      );
    },
    { signal },
  );
  return tag;
}

/** The built package and each package that it depends on, in the node_modules of `folder`, as an install puts them there. */
async function installedPackage(folder: string) {
  const files: { path: string; data: Uint8Array; mode: number }[] = [];
  const sources = new Map<string, string>();
  const install = async (source: string): Promise<void> => {
    const manifest = Manifest.parse(
      JSON.parse(await readFile(join(source, 'package.json'), 'utf8')),
    );
    const installed = sources.get(manifest.name);
    if (installed === source) return;
    assert.equal(installed, undefined, `two versions of ${manifest.name}`);
    sources.set(manifest.name, source);
    files.push(
      ...(await Array.fromAsync(
        glob('**/*.{js,cjs,mjs,json}', {
          cwd: source,
          exclude: ['**/node_modules/**'],
        }),
        async (path) => ({
          path: posix.join(
            folder,
            'node_modules',
            manifest.name,
            ...path.split(sep),
          ),
          data: await readFile(join(source, path)),
          mode: 0o644,
        }),
      )),
    );
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      const found = findPackageJSON(
        dependency,
        pathToFileURL(join(source, 'package.json')),
      );
      if (found === undefined)
        throw new Error(`${manifest.name} needs ${dependency}`);
      await install(await realpath(dirname(found)));
    }
  };
  await install(join(import.meta.dirname, '..'));
  return files;
}

void test.each(
  [
    { release: 263, distribution: DEBIAN },
    { release: 259, distribution: UBUNTU },
  ],
  ({ release, distribution }) =>
    test(`a program that asks its user manager for the Version gets the one that systemctl --version of the same machine prints, on systemd ${release}`, async (t) => {
      // Arrange
      const testbed = new DockerTestbed({ environment: process.env });
      await using machine = await testbed.start(
        {
          Image: await machineImage(testbed, distribution, t.signal),
          HostConfig: {
            SecurityOpt: ['writable-cgroups=true'],
            Tmpfs: { '/run': '', '/run/lock': '' },
          },
        },
        {
          wait: {
            timeout: 30_000,
            until: async ({ container }, signal) => {
              const ready =
                'systemctl is-system-running --wait && systemctl start user@1001.service';
              // An exec can come before systemd opens its socket.
              await waitFor(
                async () => {
                  const { exitCode, output } = await container.exec(
                    { Cmd: ['sh', '-c', ready] },
                    { signal },
                  );
                  assert.equal(exitCode, 0, output);
                },
                { signal },
              );
            },
          },
        },
      );
      await machine.writeFiles([
        ...(await installedPackage('/opt/program')),
        {
          path: '/opt/program/version.mjs',
          data: `
            import { Manager } from '@zukhruf/systemd';
            const manager = new Manager(['--user'], { env: process.env, clock: globalThis });
            console.log(JSON.stringify(await manager.show(['Version'])));
          `,
          mode: 0o644,
        },
      ]);

      // Act
      const program = await machine.exec({
        Cmd: ['node', '/opt/program/version.mjs'],
        User: 'runner',
        Env: ['XDG_RUNTIME_DIR=/run/user/1001'],
      });

      // Assert
      assert.equal(program.exitCode, 0, program.output);
      const systemctl = await machine.exec({ Cmd: ['systemctl', '--version'] });
      const printed = /^systemd (\d+) \((.+)\)$/m.exec(systemctl.stdout);
      assert.equal(printed?.[1], String(release), systemctl.output);
      assert.deepEqual(JSON.parse(program.stdout), { Version: printed[2] });
    }),
);

void test('a program that asks its user manager for the Version with no XDG_RUNTIME_DIR gets an ExitError, because systemctl cannot reach that manager', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  await using machine = await testbed.start(
    {
      Image: await machineImage(testbed, DEBIAN, t.signal),
      HostConfig: {
        SecurityOpt: ['writable-cgroups=true'],
        Tmpfs: { '/run': '', '/run/lock': '' },
      },
    },
    {
      wait: {
        timeout: 30_000,
        until: async ({ container }, signal) => {
          const ready =
            'systemctl is-system-running --wait && systemctl start user@1001.service';
          // An exec can come before systemd opens its socket.
          await waitFor(
            async () => {
              const { exitCode, output } = await container.exec(
                { Cmd: ['sh', '-c', ready] },
                { signal },
              );
              assert.equal(exitCode, 0, output);
            },
            { signal },
          );
        },
      },
    },
  );
  await machine.writeFiles([
    ...(await installedPackage('/opt/program')),
    {
      path: '/opt/program/no-runtime-dir.mjs',
      data: `
        import assert from 'node:assert/strict';
        import { ExitError } from '@zukhruf/process';
        import { Manager } from '@zukhruf/systemd';
        const manager = new Manager(['--user'], { env: process.env, clock: globalThis });
        await assert.rejects(manager.show(['Version']), (error) => {
          assert.ok(error instanceof ExitError, error);
          assert.match(error.stderr, /^Failed to connect to /);
          return true;
        });
      `,
      mode: 0o644,
    },
  ]);

  // Act
  const program = await machine.exec({
    Cmd: ['node', '/opt/program/no-runtime-dir.mjs'],
    User: 'runner',
  });

  // Assert
  assert.equal(program.exitCode, 0, program.output);
});
