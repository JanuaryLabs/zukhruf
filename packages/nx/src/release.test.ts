import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { parseJson } from '@nx/devkit';

import { Command, ExitError } from '@zukhruf/process';

import { workspace } from './testing/workspace.ts';

const json = (value: object) => `${JSON.stringify(value)}\n`;
const ms = (version: string) => ({
  'node_modules/ms': {
    version,
    resolved: `https://registry.npmjs.org/ms/-/ms-${version}.tgz`,
    integrity: `sha512-${version}`,
  },
});
// What npm writes in the lock file for a package of the workspace.
const link = (name: string, manifest: object) => ({
  [`node_modules/${name}`]: { resolved: `packages/${name}`, link: true },
  [`packages/${name}`]: manifest,
});
const signals = {
  name: 'signals',
  version: '0.1.0',
  dependencies: { ms: '^2.0.0' },
};

/**
 * A repo that extends the release.json of this package, as npm-release leaves
 * it, whose public package `signals` depends on ms and has the release 0.1.0.
 */
async function releasedWorkspace(signal: AbortSignal) {
  await using resources = new AsyncDisposableStack();
  const probe = resources.use(
    await workspace({
      files: {
        '.gitignore': '.nx\nhome\nnode_modules\n',
        'nx.json': json({
          extends: '@zukhruf/nx/release.json',
          useDaemonProcess: false,
        }),
        'packages/signals/package.json': json(signals),
        'packages/signals/index.js': 'export const signals = 1;\n',
      },
      plugins: [],
      links: ['nx', '@zukhruf/nx'],
      packages: { ...ms('2.1.2'), ...link('signals', signals) },
      signal,
    }),
  );
  const run = async (command: string, ...args: string[]) => {
    const done = await new Command(command, args, {
      // Out of reach of the user's git config and hooks, and of the
      // environment of the Nx task that runs the test. The bins of the
      // workspace are on PATH, as npx sets it: the preVersionCommand of nx
      // release calls nx by its name.
      env: {
        PATH: `${join(probe.path, 'node_modules/.bin')}:${process.env['PATH'] ?? ''}`,
        HOME: join(probe.path, 'home'),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'probe',
        GIT_AUTHOR_EMAIL: 'probe@example.invalid',
        GIT_COMMITTER_NAME: 'probe',
        GIT_COMMITTER_EMAIL: 'probe@example.invalid',
        NX_DAEMON: 'false',
        NX_NO_CLOUD: 'true',
      },
      clock: globalThis,
      cwd: probe.path,
    }).run({ signal });
    if (done.exitCode !== 0) {
      throw new ExitError([command, ...args].join(' '), done);
    }
  };
  const commit = async (message: string) => {
    await run('git', 'add', '--all');
    await run('git', 'commit', '--quiet', '--message', message);
  };
  await run('git', 'init', '--quiet');
  await commit('feat(signals): the first package');
  await run('git', 'tag', 'release/0.1.0');
  const owned = resources.move();
  return {
    probe,
    commit,
    /** The version of signals after `nx release version`. */
    release: async () => {
      await run('nx', 'release', 'version');
      const manifest = parseJson<{ version: string }>(
        await probe.read('packages/signals/package.json'),
      );
      return manifest.version;
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

test('a feat commit that adds a private package and its lock-file link releases no public package', async (t) => {
  await using released = await releasedWorkspace(t.signal);
  const { probe, commit, release } = released;
  const notes = { name: 'notes', version: '0.0.0', private: true };
  await probe.write('packages/notes/package.json', json(notes));
  await probe.lockfile({
    ...ms('2.1.2'),
    ...link('signals', signals),
    ...link('notes', notes),
  });
  await commit('feat(notes): a private package');

  assert.equal(await release(), '0.1.0');
});

test('a fix commit of a public package releases it', async (t) => {
  await using released = await releasedWorkspace(t.signal);
  const { probe, commit, release } = released;
  await probe.write('packages/signals/index.js', 'export const signals = 2;\n');
  await commit('fix(signals): the count');

  assert.equal(await release(), '0.1.1');
});

test('a fix commit that moves only the locked version of a dependency of a public package releases it', async (t) => {
  await using released = await releasedWorkspace(t.signal);
  const { probe, commit, release } = released;
  await probe.lockfile({ ...ms('2.1.3'), ...link('signals', signals) });
  await commit('fix(deps): ms moves to 2.1.3');

  assert.equal(await release(), '0.1.1');
});
