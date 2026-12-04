import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { isolatedEnvironment } from './testing/hooked-repository.ts';
import { repository } from './testing/pre-push-repository.ts';

const hook = `import { NewestRelease, prePush } from '@zukhruf/git-hooks';
await prePush([new NewestRelease({ scope: '@zukhruf' })]);
`;

// One version of a package that the registry can serve: its manifest and
// its `npm pack` tarball.
interface Published {
  readonly name: string;
  readonly version: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly tarball: Buffer;
}

// An npm registry on 127.0.0.1 that serves the packument of each package,
// with the versions that it released, and their tarballs. `release` publishes
// one more version as `latest`. `onInstall` runs at each request of an
// `npm install`, before the registry answers it.
async function registry(
  packages: readonly Published[],
  released: Set<string>,
  onInstall: () => Promise<void>,
) {
  const server = createServer((request, response) => {
    void (async () => {
      if (request.headers['npm-command'] === 'install') await onInstall();
      const path = decodeURIComponent(request.url ?? '');
      const versions = packages.filter(
        ({ name, version }) =>
          path === `/${name}` && released.has(`${name}@${version}`),
      );
      if (versions.length > 0) {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            name: versions[0]?.name,
            'dist-tags': { latest: versions.at(-1)?.version },
            versions: Object.fromEntries(
              versions.map(({ name, version, dependencies, tarball }) => [
                version,
                {
                  name,
                  version,
                  dependencies,
                  dist: {
                    tarball: `${url}/${name}/-/${name.split('/').at(-1)}-${version}.tgz`,
                    integrity: `sha512-${hash('sha512', tarball, 'base64')}`,
                    shasum: hash('sha1', tarball, 'hex'),
                  },
                },
              ]),
            ),
          }),
        );
        return;
      }
      const bytes = packages.find(
        ({ name, version }) =>
          path === `/${name}/-/${name.split('/').at(-1)}-${version}.tgz` &&
          released.has(`${name}@${version}`),
      )?.tarball;
      if (bytes === undefined) {
        response.statusCode = 404;
        response.end('{}');
        return;
      }
      response.end(bytes);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);
  const url = `http://127.0.0.1:${address.port}`;
  const close = async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return {
    url,
    release: (version: string) => released.add(version),
    close,
    [Symbol.asyncDispose]: close,
  };
}

// A repo with the hook, whose root and whose project `tool`, which has a
// lockfile of its own, install @zukhruf/x 1.0.0 from the registry: the root
// with `^1.0.0`, `tool` with the exact `1.0.0`. Its first commit is on the
// remote, and its second commit, `local`, is not. The registry released
// @zukhruf/x 1.0.0, @zukhruf/y 1.0.0 and `carrier`, a third party that
// depends on @zukhruf/y ^1.0.0; it can release @zukhruf/x 1.1.0, whose
// dependencies are `next`, and @zukhruf/y 1.1.0. With `carrier`, the root
// also depends on carrier 1.0.0. With `linkedOutside`, the root also depends
// on `outside`, a folder beside the repo (`file:../outside`), which npm records
// as a link outside the repo. With `toolLink`, `tool` also depends on a folder
// by a link: `'repo'` links `shared`, a folder of the repo
// (`file:../shared`), and `'above'` links `outside`, a folder beside the repo
// (`file:../../outside`). `onInstall` runs at each request of an
// `npm install`.
async function releasedRepository(
  top: string,
  {
    next = {},
    carrier = false,
    linkedOutside = false,
    toolLink,
    onInstall = async () => {},
  }: {
    readonly next?: Readonly<Record<string, string>>;
    readonly carrier?: boolean;
    readonly linkedOutside?: boolean;
    readonly toolLink?: 'repo' | 'above';
    readonly onInstall?: () => Promise<void>;
  } = {},
) {
  const packHome = join(top, 'pack-home');
  await mkdir(packHome);
  const packages: Published[] = [];
  for (const [name, version, dependencies] of [
    ['@zukhruf/x', '1.0.0', {}],
    ['@zukhruf/x', '1.1.0', next],
    ['@zukhruf/y', '1.0.0', {}],
    ['@zukhruf/y', '1.1.0', {}],
    ['carrier', '1.0.0', { '@zukhruf/y': '^1.0.0' }],
  ] as const) {
    await using source = await new TemporaryFiles().directory(`pack-`, {
      parent: top,
      files: {
        'package.json': JSON.stringify({ name, version, dependencies }),
        'index.js': `exports.version = '${version}';\n`,
      },
    });
    const pack = await new Command(
      'npm',
      ['pack', '--pack-destination', top, '--offline'],
      {
        env: isolatedEnvironment(packHome),
        clock: globalThis,
        cwd: source.path,
      },
    ).run();
    if (pack.exitCode !== 0) throw new ExitError('npm pack', pack);
    packages.push({
      name,
      version,
      dependencies,
      tarball: await readFile(
        join(top, `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`),
      ),
    });
  }
  const npmRegistry = await registry(
    packages,
    new Set(['@zukhruf/x@1.0.0', '@zukhruf/y@1.0.0', 'carrier@1.0.0']),
    onInstall,
  );
  const repo = await repository(top, hook, {
    npm_config_registry: npmRegistry.url,
    npm_config_fetch_retries: '0',
  });
  const npm = async (folder: string, ...args: string[]) => {
    const run = await new Command('npm', [...args, '--no-audit', '--no-fund'], {
      env: repo.environment,
      clock: globalThis,
      cwd: join(repo.root, folder),
    }).run();
    if (run.exitCode !== 0) throw new ExitError('npm', run);
  };
  await repo.write('.gitignore', 'node_modules\n');
  await repo.write(
    'package.json',
    `${JSON.stringify(
      {
        name: 'probe',
        private: true,
        type: 'module',
        dependencies: {
          '@zukhruf/x': '^1.0.0',
          ...(carrier ? { carrier: '1.0.0' } : {}),
          ...(linkedOutside ? { outside: 'file:../outside' } : {}),
        },
      },
      null,
      2,
    )}\n`,
  );
  await repo.write(
    'tool/package.json',
    `${JSON.stringify(
      {
        name: 'tool',
        private: true,
        dependencies: {
          '@zukhruf/x': '1.0.0',
          ...(toolLink === 'repo' ? { shared: 'file:../shared' } : {}),
          ...(toolLink === 'above' ? { outside: 'file:../../outside' } : {}),
        },
      },
      null,
      2,
    )}\n`,
  );
  if (toolLink === 'repo')
    await repo.write(
      'shared/package.json',
      JSON.stringify({ name: 'shared', version: '1.0.0' }),
    );
  if (linkedOutside || toolLink === 'above') {
    await mkdir(join(top, 'outside'));
    await writeFile(
      join(top, 'outside/package.json'),
      JSON.stringify({ name: 'outside', version: '1.0.0' }),
    );
  }
  await npm('.', 'install');
  await npm('tool', 'install');
  await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.write('a.txt', 'a\n');
  const local = await repo.commit('second');
  return {
    ...repo,
    registry: npmRegistry,
    local,
    head: async () => (await repo.git('rev-parse', 'main')).trim(),
    remoteHead: async () =>
      (await repo.gitIn(repo.remote, 'rev-parse', 'main')).trim(),
    // The pin of @zukhruf/x in a package.json of a commit.
    pin: async (commit: string, path: string) => {
      const manifest: Manifest = JSON.parse(
        await repo.git('show', `${commit}:${path}`),
      );
      return manifest.dependencies?.['@zukhruf/x'];
    },
    // The version of a package, @zukhruf/x by default, that a lockfile of a
    // commit installs.
    locked: async (commit: string, path: string, name = '@zukhruf/x') => {
      const lockfile: LockfileJson = JSON.parse(
        await repo.git('show', `${commit}:${path}`),
      );
      return lockfile.packages[`node_modules/${name}`]?.version;
    },
    // The version of @zukhruf/x installed in a folder of the working tree.
    installed: async (folder: string) => {
      const manifest: Manifest = JSON.parse(
        await readFile(
          join(repo.root, folder, 'node_modules/@zukhruf/x/package.json'),
          'utf8',
        ),
      );
      return manifest.version;
    },
  };
}

// What the tests read of a package.json and of a package-lock.json.
interface Manifest {
  readonly version?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
}

interface LockfileJson {
  readonly packages: Readonly<
    Record<string, { readonly version?: string } | undefined>
  >;
}

test('a push of the checked-out branch whose lockfiles install an older release commits the move of each pin and each lockfile to the newest release, stops the push once, and the next push passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  const sha =
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 2 lockfiles as ([0-9a-f]{7}); push again$/m.exec(
      stopped.stderr,
    )?.[1];
  assert.ok(sha, stopped.stderr);
  const bump = await repo.head();
  assert.ok(bump.startsWith(sha));
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  assert.deepEqual(
    (await repo.git('diff', '--name-only', repo.local, bump))
      .trim()
      .split('\n'),
    [
      'package-lock.json',
      'package.json',
      'tool/package-lock.json',
      'tool/package.json',
    ],
  );
  assert.equal(
    (await repo.git('log', '-1', '--format=%s', bump)).trim(),
    'chore(deps): @zukhruf packages move to 1.1.0',
  );
  assert.equal(await repo.pin(bump, 'package.json'), '^1.1.0');
  assert.equal(await repo.pin(bump, 'tool/package.json'), '1.1.0');
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
  assert.equal(await repo.locked(bump, 'tool/package-lock.json'), '1.1.0');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.installed('.'), '1.1.0');
  assert.equal(await repo.installed('tool'), '1.1.0');
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stderr, /^bump\s+@zukhruf packages are at 1\.1\.0$/m);
  assert.equal(await repo.remoteHead(), bump);
});

test('a push whose lockfiles install the newest release passes and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^bump\s+@zukhruf packages are at 1\.0\.0$/m);
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.remoteHead(), repo.local);
});

test('a package.json that the move writes, with an edit that is not committed, skips the step, names the file, and writes nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  const edited = `${JSON.stringify(
    {
      name: 'tool',
      description: 'an edit of another session',
      private: true,
      dependencies: { '@zukhruf/x': '1.0.0' },
    },
    null,
    2,
  )}\n`;
  await repo.write('tool/package.json', edited);

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: @zukhruf packages are behind 1\.1\.0, but these files have changes that are not committed:\n\s+tool\/package\.json$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(
    await readFile(join(repo.root, 'tool/package.json'), 'utf8'),
    edited,
  );
  assert.equal(
    await repo.git('status', '--porcelain'),
    ' M tool/package.json\n',
  );
  assert.equal(await repo.installed('tool'), '1.0.0');
});

test('a registry that does not answer, with nothing in the npm cache, skips the step, and the push goes on', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  await repo.registry.close();
  // npm answers from its cache when the registry does not answer, so the
  // cache of the install goes too.
  await rm(join(repo.top, 'home/.npm'), { recursive: true, force: true });

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: npm view @zukhruf\/x dist-tags.latest failed: .+; the push goes on$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.remoteHead(), repo.local);
});

test('a push that does not send the checked-out branch skips the step and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  await repo.git('branch', 'feature');

  // Act
  const result = await repo.push('--quiet', 'origin', 'feature');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: the push does not send main at HEAD \([0-9a-f]{7}\)$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal((await repo.git('rev-parse', 'feature')).trim(), repo.local);
});

test('a commit of another session on the branch while npm updates the lockfiles skips the step, and the branch, the index and the working tree keep what that session wrote', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  // The peer commits at the first install request of the hook, after the
  // installs of the arrange step.
  let armed = false;
  let peer = '';
  const repo = await releasedRepository(folder.path, {
    onInstall: async () => {
      if (!armed || peer !== '') return;
      await repo.write('notes.txt', 'a peer commit\n');
      peer = await repo.commit('peer');
    },
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  armed = true;

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: main moved while the step ran, so nothing is committed: .+$/m,
  );
  assert.notEqual(peer, '');
  assert.equal(await repo.head(), peer);
  assert.equal((await repo.git('rev-parse', `${peer}^`)).trim(), repo.local);
  assert.equal(await repo.pin(peer, 'tool/package.json'), '1.0.0');
  assert.equal(await repo.locked(peer, 'package-lock.json'), '1.0.0');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.installed('.'), '1.0.0');
});

test('a release whose dependency npm does not serve yet skips the step, commits nothing, and leaves the working tree', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    next: { '@zukhruf/y': '^1.1.0' },
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: @zukhruf 1\.1\.0 is still reaching npm; the next push takes it$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.remoteHead(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.installed('.'), '1.0.0');
});

test('a package of the scope that a third party brings in moves to the newest version that its range allows, in a commit of the lockfile alone', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, { carrier: true });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/y@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 1 lockfile as [0-9a-f]{7}; push again$/m,
  );
  const bump = await repo.head();
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  assert.equal(
    (await repo.git('diff', '--name-only', repo.local, bump)).trim(),
    'package-lock.json',
  );
  assert.equal(
    await repo.locked(bump, 'package-lock.json', '@zukhruf/y'),
    '1.1.0',
  );
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.0.0');
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a lockfile that links a package from another checkout skips the step and writes nothing, because a bump in a snapshot would drop the link', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, { linkedOutside: true });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  const lockfile = await readFile(join(repo.root, 'package-lock.json'), 'utf8');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: @zukhruf packages are behind, but these lockfiles link packages from another checkout, which a bump in a snapshot would drop; bump them by hand:\n\s+package-lock\.json: 1 link, such as outside → \.\.\/outside$/m,
  );
  assert.equal(await repo.remoteHead(), repo.local);
  assert.equal(
    await readFile(join(repo.root, 'package-lock.json'), 'utf8'),
    lockfile,
  );
});

test('a lockfile of a project that links a folder of the repo moves to the newest release and keeps the link, because the link resolves in the snapshot', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, { toolLink: 'repo' });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 2 lockfiles as [0-9a-f]{7}; push again$/m,
  );
  const bump = await repo.head();
  assert.equal(await repo.locked(bump, 'tool/package-lock.json'), '1.1.0');
  const lockfile: {
    readonly packages: Readonly<Record<string, unknown>>;
  } = JSON.parse(await repo.git('show', `${bump}:tool/package-lock.json`));
  assert.deepEqual(lockfile.packages['node_modules/shared'], {
    resolved: '../shared',
    link: true,
  });
});

test('a lockfile of a project that links a folder above the repo root skips the step and writes nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, { toolLink: 'above' });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^\s+tool\/package-lock\.json: 1 link, such as outside → \.\.\/\.\.\/outside$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.remoteHead(), repo.local);
});
