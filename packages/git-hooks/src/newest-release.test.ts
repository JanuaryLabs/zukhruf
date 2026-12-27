import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { glob, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import {
  installHook,
  isolatedEnvironment,
} from './testing/hooked-repository.ts';
import { repository } from './testing/pre-push-repository.ts';

const hook = `import { NewestRelease, prePush } from '@zukhruf/git-hooks';
await prePush([new NewestRelease({ scopes: ['@zukhruf'] })]);
`;

// The hook with one NewestRelease that moves @zukhruf and @eltjs together.
const bothScopesHook = `import { NewestRelease, prePush } from '@zukhruf/git-hooks';
await prePush([new NewestRelease({ scopes: ['@zukhruf', '@eltjs'] })]);
`;

// The hook with one NewestRelease for each scope, @zukhruf first.
const scopeByScopeHook = `import { NewestRelease, prePush } from '@zukhruf/git-hooks';
await prePush([
  new NewestRelease({ scopes: ['@zukhruf'] }),
  new NewestRelease({ scopes: ['@eltjs'] }),
]);
`;

// A pre-commit hook whose one step loads @eltjs/z from the install of the
// staged commit, as a build of the repo resolves the imports of its packages.
const loadsElt = `import { Step, preCommit } from '@zukhruf/git-hooks';
import type { Commit } from '@zukhruf/git-hooks';

class LoadsElt extends Step<Commit> {
  readonly name = 'load';

  async run(commit: Commit) {
    const snapshot = await commit.snapshot({ packages: true });
    const node = await snapshot.run(process.execPath, ['--eval', "require('@eltjs/z')"]);
    return node.status === 0 ? this.pass('@eltjs/z loads') : this.fail(node.stderr);
  }
}

await preCommit([new LoadsElt()]);
`;

// One version of a package that the registry can serve: its manifest and
// its `npm pack` tarball. `manifest` holds the other fields of its
// package.json, such as `bin` and `nx-migrations`.
interface Published {
  readonly name: string;
  readonly version: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly manifest?: Readonly<Record<string, unknown>>;
  readonly tarball: Buffer;
}

// An npm registry on 127.0.0.1 that serves the packument of each package,
// with the versions that it released, and their tarballs. `release` publishes
// one more version as `latest`, months ago by its `time`, and `releaseNow` at
// this moment. `releaseBeforeTarball` lists it as `latest`
// in the packument while its tarball still answers 404, as npm's CDN does for
// some seconds after a publish. `releaseToView` publishes it now for `npm view`
// alone, as when a server of npm's CDN that lags answers the other commands,
// until `releaseNow` serves it to each. `onInstall` runs at each request of an
// `npm install`, before the registry answers it.
async function registry(
  packages: readonly Published[],
  released: Set<string>,
  onInstall: () => Promise<void>,
) {
  const unserved = new Set<string>();
  const viewed = new Set<string>();
  const publishedNow = new Map<string, string>();
  const server = createServer((request, response) => {
    void (async () => {
      if (request.headers['npm-command'] === 'install') await onInstall();
      const path = decodeURIComponent(request.url ?? '');
      const versions = packages.filter(
        ({ name, version }) =>
          path === `/${name}` &&
          released.has(`${name}@${version}`) &&
          (request.headers['npm-command'] === 'view' ||
            !viewed.has(`${name}@${version}`)),
      );
      if (versions.length > 0) {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            name: versions[0]?.name,
            'dist-tags': { latest: versions.at(-1)?.version },
            time: Object.fromEntries(
              versions.map(({ name, version }) => [
                version,
                publishedNow.get(`${name}@${version}`) ??
                  '2026-01-01T00:00:00.000Z',
              ]),
            ),
            versions: Object.fromEntries(
              versions.map(
                ({ name, version, dependencies, manifest, tarball }) => [
                  version,
                  {
                    ...manifest,
                    name,
                    version,
                    dependencies,
                    dist: {
                      tarball: `${url}/${name}/-/${name.slice(name.lastIndexOf('/') + 1)}-${version}.tgz`,
                      integrity: `sha512-${hash('sha512', tarball, 'base64')}`,
                      shasum: hash('sha1', tarball, 'hex'),
                    },
                  },
                ],
              ),
            ),
          }),
        );
        return;
      }
      const bytes = packages.find(
        ({ name, version }) =>
          path ===
            `/${name}/-/${name.slice(name.lastIndexOf('/') + 1)}-${version}.tgz` &&
          released.has(`${name}@${version}`) &&
          !unserved.has(`${name}@${version}`),
      )?.tarball;
      // The hook installs a snapshot with `npx npm@latest`, which asks this
      // registry for npm: its packument and tarballs come from npmjs.
      if (path === '/npm' || path.startsWith('/npm/-/')) {
        response.statusCode = 302;
        response.setHeader('location', `https://registry.npmjs.org${path}`);
        response.end();
        return;
      }
      if (bytes === undefined) {
        response.statusCode = 404;
        response.end('{}');
        return;
      }
      response.end(bytes);
    })();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (typeof address !== 'object' || address === null)
    throw new TypeError('The registry listens on no port');
  const url = `http://127.0.0.1:${address.port}`;
  const close = async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  };
  return {
    url,
    release: (version: string) => released.add(version),
    releaseNow: (version: string) => {
      viewed.delete(version);
      released.add(version);
      publishedNow.set(version, new Date().toISOString());
    },
    releaseToView: (version: string) => {
      viewed.add(version);
      released.add(version);
      publishedNow.set(version, new Date().toISOString());
    },
    releaseBeforeTarball: (version: string) => {
      released.add(version);
      unserved.add(version);
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}

type Registry = Awaited<ReturnType<typeof registry>>;

// A repo with the hook, whose root and whose project `tool`, which has a
// lockfile of its own, install @zukhruf/x 1.0.0 from the registry: the root
// with `^1.0.0`, `tool` with the exact `1.0.0`. Its first commit is on the
// remote, and its second commit, `local`, is not. The registry released
// @zukhruf/x 1.0.0, @zukhruf/y 1.0.0 and `carrier`, a third party that
// depends on @zukhruf/y at `carrierRange`; it can release @zukhruf/x 1.1.0 and
// 1.2.0, whose dependencies are `next` and whose optional ones are
// `nextOptional`, and @zukhruf/y 1.1.0 and 1.2.0. It also has the versions
// `prereleases` of @zukhruf/y, and released the first; its version
// `deprecated` is deprecated. With `carrier`, the root
// also depends on carrier 1.0.0, and with `carrier: 'bundles'`, carrier has
// @zukhruf/y 1.0.0 in its tarball. The root also depends on `pins`. With
// `eltWorkspaces`, the root's workspaces
// are `../elt/packages/*`, the packages @elt/a and @elt/b of a checkout beside
// the repo, as context-compiler's are, and @elt/a depends on @elt/b. With
// `toolLink`, `tool` also links a folder: `'repo'` depends on `shared`, a
// folder of the repo (`file:../shared`), and with `'above'` its workspace is
// `outside`, a folder beside the folder of the repo (`../../../outside`). npm
// keeps a `file:` link of the lockfile whose folder it cannot find, but finds a
// workspace only in its folder.
// With `nextPeers`, @zukhruf/x 1.1.0 has these peerDependencies, and the
// registry released `peer` 1.0.0, 1.1.0, 1.2.0 and 2.0.0. With `peerPin`, the
// root pins `peer` with it in its devDependencies.
// `onInstall` runs at each request of an `npm install`. With `preCommit`, the
// first commit also holds `.husky/pre-commit`, the hook in `.husky` that the
// pushes name with core.hooksPath. With `eltjs`, the root also depends on
// @eltjs/z ^0.1.0: @eltjs/z 0.1.0 loads `@zukhruf/x/old.js`, which @zukhruf/x
// 1.0.0 has and 1.1.0 drops, and the registry can release @eltjs/z 0.2.0,
// which loads only the main module of @zukhruf/x ^1.0.0. With `eltjsPeers`,
// @eltjs/z 0.2.0 has these peerDependencies. `prePush` is the pre-push hook.
async function releasedRepository(
  top: string,
  {
    next = {},
    nextOptional = {},
    carrier = false,
    carrierRange = '^1.0.0',
    prereleases = [],
    deprecated = '',
    pins = {},
    eltWorkspaces = false,
    toolLink,
    nextPeers = {},
    peerPin,
    onInstall = async () => {},
    preCommit,
    eltjs = false,
    eltjsPeers = {},
    prePush = hook,
  }: {
    readonly next?: Readonly<Record<string, string>>;
    readonly nextOptional?: Readonly<Record<string, string>>;
    readonly carrier?: boolean | 'bundles';
    readonly carrierRange?: string;
    readonly prereleases?: readonly string[];
    readonly deprecated?: string;
    readonly pins?: Readonly<Record<string, string>>;
    readonly eltWorkspaces?: boolean;
    readonly toolLink?: 'repo' | 'above';
    readonly nextPeers?: Readonly<Record<string, string>>;
    readonly peerPin?: string;
    readonly onInstall?: () => Promise<void>;
    readonly preCommit?: string;
    readonly eltjs?: boolean;
    readonly eltjsPeers?: Readonly<Record<string, string>>;
    readonly prePush?: string;
  } = {},
) {
  const packHome = join(top, 'pack-home');
  await mkdir(packHome);
  const packages: Published[] = [];
  const peered = peerPin !== undefined || Object.keys(nextPeers).length > 0;
  const peerVersions = peered ? ['1.0.0', '1.1.0', '1.2.0', '2.0.0'] : [];
  const index = (version: string) => `exports.version = '${version}';\n`;
  const sources: readonly {
    readonly name: string;
    readonly version: string;
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly peerDependencies?: Readonly<Record<string, string>>;
    readonly optionalDependencies?: Readonly<Record<string, string>>;
    readonly bundleDependencies?: readonly string[];
    readonly deprecated?: string;
    readonly files?: Readonly<Record<string, string>>;
  }[] = [
    {
      name: '@zukhruf/x',
      version: '1.0.0',
      files: { 'index.js': index('1.0.0'), 'old.js': index('1.0.0') },
    },
    ...['1.1.0', '1.2.0'].map((version) => ({
      name: '@zukhruf/x',
      version,
      dependencies: next,
      peerDependencies: nextPeers,
      optionalDependencies: nextOptional,
    })),
    ...[...prereleases, '1.0.0', '1.1.0', '1.2.0'].map((version) => ({
      name: '@zukhruf/y',
      version,
      ...(version === deprecated ? { deprecated: 'broken' } : {}),
    })),
    {
      name: 'carrier',
      version: '1.0.0',
      dependencies: { '@zukhruf/y': carrierRange },
      ...(carrier === 'bundles'
        ? {
            bundleDependencies: ['@zukhruf/y'],
            files: {
              'index.js': index('1.0.0'),
              'node_modules/@zukhruf/y/package.json': JSON.stringify({
                name: '@zukhruf/y',
                version: '1.0.0',
              }),
            },
          }
        : {}),
    },
    ...peerVersions.map((version) => ({ name: 'peer', version })),
    ...(eltjs
      ? [
          {
            name: '@eltjs/z',
            version: '0.1.0',
            dependencies: { '@zukhruf/x': '^1.0.0' },
            files: { 'index.js': "require('@zukhruf/x/old.js');\n" },
          },
          {
            name: '@eltjs/z',
            version: '0.2.0',
            dependencies: { '@zukhruf/x': '^1.0.0' },
            peerDependencies: eltjsPeers,
            files: { 'index.js': "require('@zukhruf/x');\n" },
          },
        ]
      : []),
  ];
  for (const {
    name,
    version,
    dependencies = {},
    peerDependencies = {},
    optionalDependencies = {},
    bundleDependencies = [],
    deprecated,
    files = { 'index.js': index(version) },
  } of sources) {
    const manifest = {
      peerDependencies,
      optionalDependencies,
      bundleDependencies,
      ...(deprecated === undefined ? {} : { deprecated }),
    };
    await using source = await new TemporaryFiles().directory(`pack-`, {
      parent: top,
      files: {
        'package.json': JSON.stringify({
          name,
          version,
          dependencies,
          ...manifest,
        }),
        ...files,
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
      manifest,
      tarball: await readFile(
        join(top, `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`),
      ),
    });
  }
  const npmRegistry = await registry(
    packages,
    new Set([
      '@zukhruf/x@1.0.0',
      '@zukhruf/y@1.0.0',
      ...prereleases.slice(0, 1).map((version) => `@zukhruf/y@${version}`),
      'carrier@1.0.0',
      ...peerVersions.map((version) => `peer@${version}`),
      ...(eltjs ? ['@eltjs/z@0.1.0'] : []),
    ]),
    onInstall,
  );
  const repo = await repository(top, prePush, {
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
          ...(carrier === false ? {} : { carrier: '1.0.0' }),
          ...pins,
          ...(eltjs ? { '@eltjs/z': '^0.1.0' } : {}),
        },
        ...(peerPin === undefined
          ? {}
          : { devDependencies: { peer: peerPin } }),
        ...(eltWorkspaces ? { workspaces: ['../elt/packages/*'] } : {}),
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
        },
        ...(toolLink === 'above' ? { workspaces: ['../../../outside'] } : {}),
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
  if (eltWorkspaces)
    for (const [name, dependencies] of [
      ['a', { '@elt/b': '1.0.0' }],
      ['b', {}],
    ] as const) {
      await mkdir(join(top, 'elt/packages', name), { recursive: true });
      await writeFile(
        join(top, 'elt/packages', name, 'package.json'),
        JSON.stringify({
          name: `@elt/${name}`,
          version: '1.0.0',
          dependencies,
        }),
      );
    }
  if (toolLink === 'above') {
    await mkdir(join(top, '../outside'));
    await writeFile(
      join(top, '../outside/package.json'),
      JSON.stringify({ name: 'outside', version: '1.0.0' }),
    );
  }
  if (preCommit !== undefined)
    await installHook(repo.root, 'pre-commit', preCommit);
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
      const manifest = parseManifest(
        await repo.git('show', `${commit}:${path}`),
      );
      return manifest.dependencies?.['@zukhruf/x'];
    },
    // The version of a package, @zukhruf/x by default, that a lockfile of a
    // commit installs.
    locked: async (commit: string, path: string, name = '@zukhruf/x') => {
      const lockfile = parseLockfile(
        await repo.git('show', `${commit}:${path}`),
      );
      return lockfile.packages[`node_modules/${name}`]?.version;
    },
    // The version of @zukhruf/x installed in a folder of the working tree.
    installed: async (folder: string) => {
      const manifest = parseManifest(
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
  readonly name?: string;
  readonly version?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

interface LockfileJson {
  readonly packages: Readonly<Record<string, Manifest | undefined>>;
}

function isManifest(value: unknown): value is Manifest {
  return (
    typeof value === 'object' &&
    value !== null &&
    (!('name' in value) || typeof value.name === 'string') &&
    (!('version' in value) || typeof value.version === 'string')
  );
}

function isLockfile(value: unknown): value is LockfileJson {
  return (
    typeof value === 'object' &&
    value !== null &&
    'packages' in value &&
    typeof value.packages === 'object' &&
    value.packages !== null &&
    Object.values(value.packages).every(isManifest)
  );
}

function parseManifest(text: string): Manifest {
  const manifest: unknown = JSON.parse(text);
  if (!isManifest(manifest)) throw new TypeError(`Not a package.json: ${text}`);
  return manifest;
}

function parseLockfile(text: string): LockfileJson {
  const lockfile: unknown = JSON.parse(text);
  if (!isLockfile(lockfile)) throw new TypeError('Not a package-lock.json');
  return lockfile;
}

// The abbreviated commit that the step says it moved @zukhruf to 1.1.0 with.
function bumpedAs(stderr: string): string {
  const sha =
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 2 lockfiles as ([0-9a-f]{7}); push again$/m.exec(
      stderr,
    )?.[1];
  if (sha === undefined) throw new Error(stderr);
  return sha;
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
  const sha = bumpedAs(stopped.stderr);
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

test("the bump commit holds what the repo's pre-commit hook staged on the bump: a step that generates a file from the installed version of a moved package stages it from the moved install", async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    preCommit: `import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Step, preCommit } from '@zukhruf/git-hooks';
import type { Commit } from '@zukhruf/git-hooks';

class InstalledVersion extends Step<Commit> {
  readonly name = 'version';

  async run(commit: Commit) {
    const generated = await commit.generate(['version.txt'], async (snapshot) => {
      const manifest = JSON.parse(
        await readFile(join(snapshot.folder, 'node_modules/@zukhruf/x/package.json'), 'utf8'),
      );
      await writeFile(join(snapshot.folder, 'version.txt'), \`\${manifest.version}\\n\`);
    });
    return this.pass(generated.entries.map(({ path }) => path).join(', '));
  }
}

await preCommit([new InstalledVersion()]);
`,
  });
  await using _ = repo.registry;
  await repo.write('version.txt', '1.0.0\n');
  const local = await repo.commit('the generated version');
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(
    stopped.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 2 lockfiles as [0-9a-f]{7}; push again$/m,
  );
  const bump = await repo.head();
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), local);
  assert.deepEqual(
    (await repo.git('diff', '--name-only', local, bump)).trim().split('\n'),
    [
      'package-lock.json',
      'package.json',
      'tool/package-lock.json',
      'tool/package.json',
      'version.txt',
    ],
  );
  assert.equal(await repo.git('show', `${bump}:version.txt`), '1.1.0\n');
  assert.equal(
    await readFile(join(repo.root, 'version.txt'), 'utf8'),
    '1.1.0\n',
  );
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await repo.remoteHead(), bump);
});

test("a pre-commit hook of the repo that fails on the bump stops the push with the hook's output, and commits and writes nothing", async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    preCommit: `console.error('the generator broke on the bump');
process.exitCode = 1;
`,
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+the pre-commit hook of the repo failed on the move of @zukhruf to 1\.1\.0:$/m,
  );
  assert.match(result.stderr, /the generator broke on the bump/);
  assert.equal(await repo.head(), repo.local);
  assert.equal(
    await repo.remoteHead(),
    (await repo.git('rev-parse', `${repo.local}^`)).trim(),
  );
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.installed('.'), '1.0.0');
});

test('a pre-commit hook of the repo that runs NoOutsideLinks passes on the bump, whose snapshot mirrors the moved install in the state folder, so the bump is committed and the next push passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    preCommit: `import { NoOutsideLinks, preCommit } from '@zukhruf/git-hooks';
await preCommit([new NoOutsideLinks()]);
`,
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(
    stopped.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 2 lockfiles as [0-9a-f]{7}; push again$/m,
  );
  const bump = await repo.head();
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await repo.remoteHead(), bump);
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

test('a push that sends no commit, with the checked-out branch level with its remote-tracking ref and its lockfiles on an older release, commits the move, stops the push once, and the next push sends the bump and passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  await repo.git('push', '--quiet', 'origin', 'main');
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  const sha = bumpedAs(stopped.stderr);
  const bump = await repo.head();
  assert.ok(bump.startsWith(sha));
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
  assert.equal(await repo.locked(bump, 'tool/package-lock.json'), '1.1.0');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.installed('.'), '1.1.0');
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stderr, /^bump\s+@zukhruf packages are at 1\.1\.0$/m);
  assert.equal(await repo.remoteHead(), bump);
});

test('a push that sends no commit, with the checked-out branch level with its remote-tracking ref and its lockfiles on the newest release, passes and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  await repo.git('push', '--quiet', 'origin', 'main');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^bump\s+@zukhruf packages are at 1\.0\.0$/m);
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.remoteHead(), repo.local);
});

test('a push of the checked-out branch as HEAD, such as git push origin HEAD, whose lockfiles install an older release commits the move and stops the push once, and the next push passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'HEAD');
  const again = await repo.push('--quiet', 'origin', 'HEAD');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  const sha = bumpedAs(stopped.stderr);
  const bump = await repo.head();
  assert.ok(bump.startsWith(sha));
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stderr, /^bump\s+@zukhruf packages are at 1\.1\.0$/m);
  assert.equal(await repo.remoteHead(), bump);
});

test('a push that sends no commit, with no remote-tracking ref of the checked-out branch, skips the step, says so, and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.git('update-ref', '-d', 'refs/remotes/origin/main');
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: the push sends no commit, and there is no origin\/main to compare main with$/m,
  );
  assert.equal(await repo.head(), repo.local);
});

test('a push to a URL that sends no commit skips the step, says so, and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  await repo.git('push', '--quiet', 'origin', 'main');
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', repo.remote, 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: the push sends no commit and names a URL, not a remote, so there is no remote-tracking ref of main$/m,
  );
  assert.equal(await repo.head(), repo.local);
});

test('a push that git refuses because the checked-out branch and its remote-tracking ref each have a commit that the other lacks skips the step, names both counts, and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.git('reset', '--quiet', '--hard', 'main~1');
  await repo.write('b.txt', 'b\n');
  const diverged = await repo.commit('another second');
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: the push sends no commit, and main is 1 commit ahead of and 1 commit behind origin\/main$/m,
  );
  assert.equal(await repo.head(), diverged);
  assert.equal(await repo.remoteHead(), repo.local);
});

test('a push of a new tag alone, which gives the hook a line for the tag only, skips the step and commits nothing, also with the checked-out branch level with its remote-tracking ref', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  await repo.git('push', '--quiet', 'origin', 'main');
  repo.registry.release('@zukhruf/x@1.1.0');
  await repo.git('tag', 'v1');

  // Act
  const result = await repo.push('--quiet', 'origin', 'v1');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: the push does not send main at HEAD \([0-9a-f]{7}\)$/m,
  );
  assert.equal(await repo.head(), repo.local);
});

test('a push that sends no commit, with the checked-out branch ahead of its remote-tracking ref, skips the step, says so, and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  await repo.git('branch', 'other', 'main~1');
  await repo.git('push', '--quiet', 'origin', 'other');
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'other');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: the push sends no commit, and main is 1 commit ahead of origin\/main$/m,
  );
  assert.equal(await repo.head(), repo.local);
});

test('a push that git refuses because the checked-out branch is behind its remote-tracking ref skips the step, says so, and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.git('reset', '--quiet', '--hard', 'main~1');
  const behind = await repo.head();
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: the push sends no commit, and main is 1 commit behind origin\/main$/m,
  );
  assert.equal(await repo.head(), behind);
  assert.equal(await repo.remoteHead(), repo.local);
});

test('a commit of another session on the branch while npm updates the lockfiles skips the step and stops the push, and the branch, the index and the working tree keep what that session wrote', async () => {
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
  assert.notEqual(result.code, 0, 'The push must stop');
  assert.match(
    result.stderr,
    /^bump\s+skipped: main moved while the step ran, so nothing is committed: .+$/m,
  );
  assert.match(
    result.stderr,
    /^✖ refs\/heads\/main moved while the hook ran: the steps judged what was there before; push again$/m,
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

test('a release whose tarball npm does not serve yet skips the step, names the 404, commits nothing, and keeps the install of the working tree', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path);
  await using _ = repo.registry;
  repo.registry.releaseBeforeTarball('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: @zukhruf 1\.1\.0 is still reaching npm: npm error 404 Not Found - GET http:\/\/127\.0\.0\.1:\d+\/@zukhruf\/x\/-\/x-1\.1\.0\.tgz.*; the next push takes it$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.remoteHead(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.installed('.'), '1.0.0');
  assert.equal(await repo.installed('tool'), '1.0.0');
});

// Pushes a repo that `options` gives while npm serves a release of the scope
// only in part: `before` publishes what npm serves before the push, and `during`
// what it adds at the first request of the hook's `npm install`. The step skips,
// says `reason`, and leaves nothing behind. Then `rest` publishes what the
// release lacks, and the next push commits the move of both packages to `version`.
async function takesTheReleaseOnceItIsWhole({
  options,
  before,
  during = () => {},
  reason,
  rest,
  version,
}: {
  readonly options: Parameters<typeof releasedRepository>[1];
  readonly before: (npm: Registry) => void;
  readonly during?: (npm: Registry) => void;
  readonly reason: string;
  readonly rest: (npm: Registry) => void;
  readonly version: string;
}) {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  let armed = false;
  const repo = await releasedRepository(folder.path, {
    ...options,
    onInstall: async () => {
      if (!armed) return;
      armed = false;
      during(repo.registry);
    },
  });
  await using _ = repo.registry;
  before(repo.registry);
  armed = true;

  // Act
  const skipped = await repo.push('--quiet', 'origin', 'main');
  const left = {
    head: await repo.head(),
    remote: await repo.remoteHead(),
    status: await repo.git('status', '--porcelain'),
    installed: await repo.installed('.'),
  };
  rest(repo.registry);
  const moved = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(skipped.code, 0, skipped.stderr);
  assert.match(
    skipped.stderr,
    /^bump\s+skipped: @zukhruf \S+ is still reaching npm: .+; the next push takes it$/m,
  );
  assert.ok(
    skipped.stderr.includes(` is still reaching npm: ${reason}; `),
    skipped.stderr,
  );
  assert.deepEqual(left, {
    head: repo.local,
    remote: repo.local,
    status: '',
    installed: '1.0.0',
  });
  assert.notEqual(moved.code, 0, moved.stderr);
  const bump = await repo.head();
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  assert.equal(await repo.locked(bump, 'package-lock.json'), version);
  assert.equal(
    await repo.locked(bump, 'package-lock.json', '@zukhruf/y'),
    version,
  );
}

test('a release whose dependent npm does not serve yet skips the step, names it, and changes nothing, and the push after npm serves it takes the release', () =>
  takesTheReleaseOnceItIsWhole({
    options: { carrier: true, prereleases: ['1.1.0-next.1'] },
    before: ({ releaseNow }) => {
      releaseNow('@zukhruf/y@1.1.0');
    },
    reason: "npm's latest of @zukhruf/x is 1.0.0, not yet 1.1.0",
    rest: ({ releaseNow }) => {
      releaseNow('@zukhruf/x@1.1.0');
    },
    version: '1.1.0',
  }));

test('a release with a package that npm does not serve yet, and that no package of the release asks for, skips the step, names it, and changes nothing, and the push after npm serves it takes the release', () =>
  takesTheReleaseOnceItIsWhole({
    options: { pins: { '@zukhruf/y': '^1.0.0' } },
    before: ({ releaseNow }) => {
      releaseNow('@zukhruf/x@1.1.0');
    },
    reason: "npm's latest of @zukhruf/y is 1.0.0, not yet 1.1.0",
    rest: ({ releaseNow }) => {
      releaseNow('@zukhruf/y@1.1.0');
    },
    version: '1.1.0',
  }));

test('a release that asks for a package of its scope as a peer that npm does not serve yet skips the step, names it, and changes nothing, and the push after npm serves it takes the release', () =>
  takesTheReleaseOnceItIsWhole({
    options: {
      pins: { '@zukhruf/y': '^1.0.0' },
      nextPeers: { '@zukhruf/y': '^1.1.0' },
    },
    before: ({ releaseNow }) => {
      releaseNow('@zukhruf/x@1.1.0');
    },
    reason: "npm's latest of @zukhruf/y is 1.0.0, not yet 1.1.0",
    rest: ({ releaseNow }) => {
      releaseNow('@zukhruf/y@1.1.0');
    },
    version: '1.1.0',
  }));

test('a package of the next release that npm serves while the step runs skips the step, names it, and changes nothing, and the push after npm serves the whole next release takes it', () =>
  takesTheReleaseOnceItIsWhole({
    options: { carrier: true },
    before: ({ releaseNow }) => {
      releaseNow('@zukhruf/x@1.1.0');
      releaseNow('@zukhruf/y@1.1.0');
    },
    during: ({ releaseNow }) => {
      releaseNow('@zukhruf/y@1.2.0');
    },
    reason:
      'package-lock.json gets @zukhruf/y 1.2.0, which npm did not serve before the move',
    rest: ({ releaseNow }) => {
      releaseNow('@zukhruf/x@1.2.0');
    },
    version: '1.2.0',
  }));

test('a package that npm install still gets at the older version skips the step, names it, and changes nothing, and the push after npm serves it to each command takes the release', () =>
  takesTheReleaseOnceItIsWhole({
    options: { carrier: true, prereleases: ['2.0.0-next.1'] },
    before: ({ releaseNow, releaseToView }) => {
      releaseNow('@zukhruf/x@1.1.0');
      releaseToView('@zukhruf/y@1.1.0');
    },
    reason:
      "package-lock.json gets @zukhruf/y 1.0.0, but npm's latest was 1.1.0",
    rest: ({ releaseNow }) => {
      releaseNow('@zukhruf/y@1.1.0');
    },
    version: '1.1.0',
  }));

test('a release that brings in a package that npm serves at the next release already skips the step, names the package that lacks it, and changes nothing, and the push after npm serves the whole next release takes it', () =>
  takesTheReleaseOnceItIsWhole({
    options: { next: { '@zukhruf/y': '^1.1.0' } },
    before: ({ releaseNow }) => {
      releaseNow('@zukhruf/x@1.1.0');
      releaseNow('@zukhruf/y@1.1.0');
      releaseNow('@zukhruf/y@1.2.0');
    },
    reason: "npm's latest of @zukhruf/x is 1.1.0, not yet 1.2.0",
    rest: ({ releaseNow }) => {
      releaseNow('@zukhruf/x@1.2.0');
    },
    version: '1.2.0',
  }));

test('a release that brings in an optional dependency of the scope that npm does not serve yet skips the step, names it, and changes nothing, and the push after npm serves it takes the release', () =>
  takesTheReleaseOnceItIsWhole({
    options: { nextOptional: { '@zukhruf/y': '^1.1.0' } },
    before: ({ releaseNow }) => {
      releaseNow('@zukhruf/x@1.1.0');
    },
    reason: 'npm error Missing: @zukhruf/y@ from lock file',
    rest: ({ releaseNow }) => {
      releaseNow('@zukhruf/y@1.1.0');
    },
    version: '1.1.0',
  }));

// Pushes a repo that `options` gives, whose lockfile has a copy of @zukhruf/y
// at `key` that the release 1.1.0 of the scope does not move, or moves to
// `version`. The step commits the move of @zukhruf/x, and the push after it
// passes with `next`.
async function movesTheScopeBesideACopy({
  options,
  releases = [],
  key,
  version,
  next,
}: {
  readonly options: Parameters<typeof releasedRepository>[1];
  readonly releases?: readonly string[];
  readonly key: string;
  readonly version: string;
  readonly next: RegExp;
}) {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, options);
  await using _ = repo.registry;
  for (const release of ['@zukhruf/x@1.1.0', '@zukhruf/y@1.1.0', ...releases])
    repo.registry.releaseNow(release);

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  const bump = bumpedAs(stopped.stderr);
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
  assert.equal(await repo.locked(bump, 'package-lock.json', key), version);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stderr, next);
  assert.equal(
    await repo.remoteHead(),
    (await repo.git('rev-parse', bump)).trim(),
  );
}

const atTheRelease = /^bump\s+@zukhruf packages are at 1\.1\.0$/m;
const nothingMoves =
  /^bump\s+skipped: @zukhruf packages are behind 1\.1\.0, but no pin and no lockfile moved: a range of another package excludes the newest version$/m;

test('a release moves the scope and keeps an alias that the repo pins to an older version of a package of it, and the next push finds nothing behind', () =>
  movesTheScopeBesideACopy({
    options: { pins: { 'y-old': 'npm:@zukhruf/y@1.0.0' } },
    key: 'y-old',
    version: '1.0.0',
    next: atTheRelease,
  }));

test('a release moves the scope and keeps an older version of a package of it that a third party bundles, and the next push finds nothing behind', () =>
  movesTheScopeBesideACopy({
    options: { carrier: 'bundles' },
    key: 'carrier/node_modules/@zukhruf/y',
    version: '1.0.0',
    next: atTheRelease,
  }));

test('a release moves the scope and keeps an older version of a package of it that the range of a third party holds', () =>
  movesTheScopeBesideACopy({
    options: { carrier: true, carrierRange: '~1.0.0' },
    key: '@zukhruf/y',
    version: '1.0.0',
    next: nothingMoves,
  }));

test('a release moves the scope, and a prerelease above it that the range of a third party asks for moves to the next prerelease', () =>
  movesTheScopeBesideACopy({
    options: {
      carrier: true,
      carrierRange: '^2.0.0-next.1',
      prereleases: ['2.0.0-next.1', '2.0.0-next.2'],
    },
    releases: ['@zukhruf/y@2.0.0-next.2'],
    key: '@zukhruf/y',
    version: '2.0.0-next.2',
    next: nothingMoves,
  }));

test('a release that npm got long ago moves the scope and keeps an older version of a package of it that npm prefers to its deprecated latest', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    carrier: true,
    deprecated: '1.1.0',
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  repo.registry.release('@zukhruf/y@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  const bump = bumpedAs(result.stderr);
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
  assert.equal(
    await repo.locked(bump, 'package-lock.json', '@zukhruf/y'),
    '1.0.0',
  );
});

test('a package that lacks a release for longer than a release takes to reach npm, as one that its scope releases no more, does not hold back a release that npm got just now', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, { carrier: true });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/y@1.1.0');
  repo.registry.releaseNow('@zukhruf/y@1.2.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  const bump = await repo.head();
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.0.0');
  assert.equal(
    await repo.locked(bump, 'package-lock.json', '@zukhruf/y'),
    '1.2.0',
  );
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

test('a release that raises a peer minimum above the version that the repo pins moves that pin, in its own style, to the newest version in the peer range, in the bump commit, and names the move', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    nextPeers: { peer: '^1.1.0' },
    peerPin: '1.0.0',
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(
    stopped.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 2 lockfiles as [0-9a-f]{7}; push again$/m,
  );
  assert.match(
    stopped.stderr,
    /^\s*moved peer in package\.json from 1\.0\.0 to 1\.2\.0: @zukhruf\/x@1\.1\.0 asks for \^1\.1\.0$/m,
  );
  const bump = await repo.head();
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  const manifest = parseManifest(
    await repo.git('show', `${bump}:package.json`),
  );
  assert.equal(manifest.devDependencies?.['peer'], '1.2.0');
  assert.equal(await repo.locked(bump, 'package-lock.json', 'peer'), '1.2.0');
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
});

// Pushes a repo that pins `peer` 1.0.0, below the registry's latest 2.0.0,
// when a release asks for `peer` at a range that every version satisfies.
async function keepsThePeerPin(range: string) {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    nextPeers: { peer: range },
    peerPin: '1.0.0',
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  const bump = bumpedAs(result.stderr);
  assert.doesNotMatch(result.stderr, /moved peer/);
  const manifest = parseManifest(
    await repo.git('show', `${bump}:package.json`),
  );
  assert.equal(manifest.devDependencies?.['peer'], '1.0.0');
  assert.equal(await repo.locked(bump, 'package-lock.json', 'peer'), '1.0.0');
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
}

test('a release that asks for a peer at * moves the pins of the scope alone and keeps an older pin of the peer', () =>
  keepsThePeerPin('*'));

test('a release that asks for a peer at an empty range moves the pins of the scope alone and keeps an older pin of the peer', () =>
  keepsThePeerPin(''));

test('a release that asks for a peer at x moves the pins of the scope alone and keeps an older pin of the peer', () =>
  keepsThePeerPin('x'));

test('a release that asks for a peer at >=0 moves the pins of the scope alone and keeps an older pin of the peer', () =>
  keepsThePeerPin('>=0'));

test('a release that asks for a peer at >=0.0.0 moves the pins of the scope alone and keeps an older pin of the peer', () =>
  keepsThePeerPin('>=0.0.0'));

test('a peer that one release asks for at * and another at a range above the pin moves to the newest version in that range, and the message names only the release with the range', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    nextPeers: { peer: '*' },
    peerPin: '1.0.0',
    eltjs: true,
    eltjsPeers: { peer: '^1.1.0' },
    prePush: bothScopesHook,
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  repo.registry.release('@eltjs/z@0.2.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.match(
    result.stderr,
    /^\s*moved peer in package\.json from 1\.0\.0 to 1\.2\.0: @eltjs\/z@0\.2\.0 asks for \^1\.1\.0$/m,
  );
  const manifest = parseManifest(await repo.git('show', 'main:package.json'));
  assert.equal(manifest.devDependencies?.['peer'], '1.2.0');
});

test('a release whose peer the repo does not pin moves the pins of the scope alone and leaves the peer to npm', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    nextPeers: { peer: '^1.1.0' },
  });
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
  assert.doesNotMatch(result.stderr, /moved peer/);
  const bump = await repo.head();
  const manifest = parseManifest(
    await repo.git('show', `${bump}:package.json`),
  );
  assert.deepEqual(manifest.dependencies, { '@zukhruf/x': '^1.1.0' });
  assert.equal(manifest.devDependencies, undefined);
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a release whose peer range npm has no version for skips the step, names the pin to move by hand, writes nothing, and the push goes on', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    nextPeers: { peer: '^3.0.0' },
    peerPin: '1.0.0',
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: @zukhruf packages are behind 1\.1\.0, but npm has no version for these peer pins, so nothing is committed; move them by hand:\n\s+package\.json: peer 1\.0\.0: @zukhruf\/x@1\.1\.0 asks for \^3\.0\.0$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.remoteHead(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.installed('.'), '1.0.0');
});

test('a step of two scopes whose lockfiles install an older release of both commits the move of both in one commit, names each scope with its version, stops the push once, and the next push passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    eltjs: true,
    prePush: bothScopesHook,
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  repo.registry.release('@eltjs/z@0.2.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.equal(
    stopped.stderr.match(/; push again$/gm)?.length,
    1,
    stopped.stderr,
  );
  assert.match(
    stopped.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 and @eltjs packages moved to 0\.2\.0 in 2 lockfiles as [0-9a-f]{7}; push again$/m,
  );
  const bump = await repo.head();
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  assert.equal(
    (await repo.git('log', '-1', '--format=%s', bump)).trim(),
    'chore(deps): @zukhruf packages move to 1.1.0 and @eltjs packages move to 0.2.0',
  );
  const manifest = parseManifest(
    await repo.git('show', `${bump}:package.json`),
  );
  assert.deepEqual(manifest.dependencies, {
    '@eltjs/z': '^0.2.0',
    '@zukhruf/x': '^1.1.0',
  });
  assert.equal(await repo.pin(bump, 'tool/package.json'), '1.1.0');
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
  assert.equal(
    await repo.locked(bump, 'package-lock.json', '@eltjs/z'),
    '0.2.0',
  );
  assert.equal(await repo.locked(bump, 'tool/package-lock.json'), '1.1.0');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
  assert.match(
    again.stderr,
    /^bump\s+@zukhruf packages are at 1\.1\.0 and @eltjs packages are at 0\.2\.0$/m,
  );
  assert.equal(await repo.remoteHead(), bump);
});

test('a step of two scopes where the release of one asks for a package of the other as a peer moves both scopes in one commit and moves no peer pin', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    eltjs: true,
    eltjsPeers: { '@zukhruf/x': '^1.1.0' },
    prePush: `import { NewestRelease, prePush } from '@zukhruf/git-hooks';
await prePush([new NewestRelease({ scopes: ['@eltjs', '@zukhruf'] })]);
`,
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  repo.registry.release('@eltjs/z@0.2.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+@eltjs packages moved to 0\.2\.0 and @zukhruf packages moved to 1\.1\.0 in 2 lockfiles as [0-9a-f]{7}; push again$/m,
  );
  assert.doesNotMatch(result.stderr, /moved @zukhruf\/x/);
  const bump = await repo.head();
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  const manifest = parseManifest(
    await repo.git('show', `${bump}:package.json`),
  );
  assert.deepEqual(manifest.dependencies, {
    '@eltjs/z': '^0.2.0',
    '@zukhruf/x': '^1.1.0',
  });
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
  assert.equal(
    await repo.locked(bump, 'package-lock.json', '@eltjs/z'),
    '0.2.0',
  );
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a step of two scopes with one scope behind and the other at its newest release moves the scope that is behind alone and names only it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    eltjs: true,
    prePush: bothScopesHook,
  });
  await using _ = repo.registry;
  repo.registry.release('@eltjs/z@0.2.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(
    stopped.stderr,
    /^bump\s+@eltjs packages moved to 0\.2\.0 in 1 lockfile as [0-9a-f]{7}; push again$/m,
  );
  const bump = await repo.head();
  assert.equal(
    (await repo.git('log', '-1', '--format=%s', bump)).trim(),
    'chore(deps): @eltjs packages move to 0.2.0',
  );
  assert.deepEqual(
    (await repo.git('diff', '--name-only', repo.local, bump))
      .trim()
      .split('\n'),
    ['package-lock.json', 'package.json'],
  );
  assert.equal(await repo.pin(bump, 'package.json'), '^1.0.0');
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.0.0');
  assert.equal(
    await repo.locked(bump, 'package-lock.json', '@eltjs/z'),
    '0.2.0',
  );
  assert.equal(again.code, 0, again.stderr);
  assert.match(
    again.stderr,
    /^bump\s+@zukhruf packages are at 1\.0\.0 and @eltjs packages are at 0\.2\.0$/m,
  );
});

test('a step for each scope stops every push when the move of the first scope breaks the old release of the second, which then never moves', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    eltjs: true,
    prePush: scopeByScopeHook,
    preCommit: loadsElt,
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  repo.registry.release('@eltjs/z@0.2.0');

  // Act
  const first = await repo.push('--quiet', 'origin', 'main');
  const second = await repo.push('--quiet', 'origin', 'main');

  // Assert
  const stopped = {
    passed: false,
    failedOnTheMove: true,
    missesTheOldModule: true,
    namesEltjs: false,
  };
  assert.deepEqual(
    [first, second].map(({ code, stderr }) => ({
      passed: code === 0,
      failedOnTheMove:
        /^bump\s+the pre-commit hook of the repo failed on the move of @zukhruf to 1\.1\.0:$/m.test(
          stderr,
        ),
      missesTheOldModule: /Cannot find module '@zukhruf\/x\/old\.js'/.test(
        stderr,
      ),
      namesEltjs: /@eltjs packages/.test(stderr),
    })),
    [stopped, stopped],
    `${first.stderr}\n${second.stderr}`,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a step of two scopes moves them together where the move of one alone breaks the old release of the other, so the bump passes the pre-commit hook of the repo and the next push passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, {
    eltjs: true,
    prePush: bothScopesHook,
    preCommit: loadsElt,
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  repo.registry.release('@eltjs/z@0.2.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(
    stopped.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 and @eltjs packages moved to 0\.2\.0 in 2 lockfiles as [0-9a-f]{7}; push again$/m,
  );
  const bump = await repo.head();
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  assert.equal(
    await repo.locked(bump, 'package-lock.json', '@eltjs/z'),
    '0.2.0',
  );
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await repo.remoteHead(), bump);
});

// The entries of a lockfile of a commit, by key.
async function lockedEntries(
  repo: { readonly git: (...args: string[]) => Promise<string> },
  commit: string,
  path: string,
): Promise<Readonly<Record<string, unknown>>> {
  const lockfile = parseLockfile(await repo.git('show', `${commit}:${path}`));
  return lockfile.packages;
}

test('a lockfile whose workspaces are packages of a checkout beside the repo moves to the newest release and keeps each link and each workspace entry, and the other checkout keeps its files', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, { eltWorkspaces: true });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  const before = await lockedEntries(repo, repo.local, 'package-lock.json');
  const elt = async () =>
    (
      await Array.fromAsync(
        glob('**', { cwd: join(folder.path, 'elt'), withFileTypes: false }),
      )
    ).sort();
  const eltFiles = await elt();

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 2 lockfiles as [0-9a-f]{7}; push again$/m,
  );
  const bump = await repo.head();
  assert.equal(await repo.locked(bump, 'package-lock.json'), '1.1.0');
  const after = await lockedEntries(repo, bump, 'package-lock.json');
  const eltKeys = [
    '../elt/packages/a',
    '../elt/packages/b',
    'node_modules/@elt/a',
    'node_modules/@elt/b',
  ];
  assert.deepEqual(
    eltKeys.filter((key) => before[key] === undefined),
    [],
  );
  assert.deepEqual(
    eltKeys.map((key) => after[key]),
    eltKeys.map((key) => before[key]),
  );
  assert.deepEqual(await elt(), eltFiles);
});

test('a lockfile of a project whose workspace is a folder two folders above the repo root skips the step and writes nothing, because the snapshot has no place beside it for that folder', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const top = join(folder.path, 'top');
  await mkdir(top);
  const repo = await releasedRepository(top, { toolLink: 'above' });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: @zukhruf packages are behind 1\.1\.0, but npm dropped these links to another checkout, so nothing is committed:\n\s+tool\/package-lock\.json: outside → \.\.\/\.\.\/\.\.\/outside$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a lockfile that links a folder of another checkout that this machine does not have skips the step and writes nothing, because npm would drop the link', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await releasedRepository(folder.path, { eltWorkspaces: true });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/x@1.1.0');
  await rm(join(folder.path, 'elt'), { recursive: true });

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: @zukhruf packages are behind 1\.1\.0, but npm dropped these links to another checkout, so nothing is committed:\n\s+package-lock\.json: @elt\/a → \.\.\/elt\/packages\/a\n\s+package-lock\.json: @elt\/b → \.\.\/elt\/packages\/b$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.remoteHead(), repo.local);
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
  const lockfile = parseLockfile(
    await repo.git('show', `${bump}:tool/package-lock.json`),
  );
  assert.deepEqual(lockfile.packages['node_modules/shared'], {
    resolved: '../shared',
    link: true,
  });
});

const zukhruf = new URL('../../../', import.meta.url).pathname;

// The packages of nx and of each package that it needs, as zukhruf installed
// them: each a folder of zukhruf's node_modules that the registry serves from
// an `npm pack` of it, so the test repo installs the real nx from 127.0.0.1.
// An optional dependency that zukhruf did not install, such as the binary of
// another platform, is left out.
async function packedNx(top: string): Promise<Published[]> {
  const lockfile = parseLockfile(
    await readFile(join(zukhruf, 'package-lock.json'), 'utf8'),
  );
  // The key of the folder that `name` resolves to from the folder `from`.
  const resolve = (from: string, name: string): string | undefined => {
    for (let base = from; ;) {
      const key = `${base === '' ? '' : `${base}/`}node_modules/${name}`;
      if (
        lockfile.packages[key] !== undefined &&
        existsSync(join(zukhruf, key))
      )
        return key;
      if (base === '') return undefined;
      const parent = base.lastIndexOf('/node_modules/');
      base = parent < 0 ? '' : base.slice(0, parent);
    }
  };
  const folders = new Set<string>();
  const queue = ['node_modules/nx'];
  for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
    if (folders.has(key)) continue;
    folders.add(key);
    const entry = lockfile.packages[key];
    for (const name of Object.keys({
      ...entry?.dependencies,
      ...entry?.optionalDependencies,
      ...entry?.peerDependencies,
    })) {
      const found = resolve(key, name);
      if (found !== undefined) queue.push(found);
    }
  }
  const destination = join(top, 'nx-packs');
  await mkdir(destination);
  const pack = await new Command(
    'npm',
    [
      'pack',
      '--ignore-scripts',
      '--offline',
      '--pack-destination',
      destination,
      ...[...folders].map((key) => join(zukhruf, key)),
    ],
    {
      env: isolatedEnvironment(join(top, 'pack-home')),
      clock: globalThis,
      cwd: top,
    },
  ).run();
  if (pack.exitCode !== 0) throw new ExitError('npm pack', pack);
  const names = new Set(
    [...folders].map((key) =>
      key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length),
    ),
  );
  const served = new Set<string>();
  const published: Published[] = [];
  for (const key of folders) {
    const manifest = parseManifest(
      await readFile(join(zukhruf, key, 'package.json'), 'utf8'),
    );
    const { name, version } = manifest;
    if (name === undefined || version === undefined)
      throw new TypeError(`${key} has no name or no version`);
    if (served.has(`${name}@${version}`)) continue;
    served.add(`${name}@${version}`);
    published.push({
      name,
      version,
      dependencies: manifest.dependencies ?? {},
      manifest: {
        ...manifest,
        optionalDependencies: Object.fromEntries(
          Object.entries(manifest.optionalDependencies ?? {}).filter(
            ([optional]) => names.has(optional),
          ),
        ),
      },
      tarball: await readFile(
        join(
          destination,
          `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`,
        ),
      ),
    });
  }
  return published;
}

// What a release of @zukhruf/nx 1.1.0 migrates: `applies` adds
// docs/migrated.md, marks nx.json and deletes legacy.txt; `throws` throws.
// Both releases also carry a migration of 1.0.0, which writes docs/stale.md,
// and `none` carries only that one.
type Migrations = 'applies' | 'throws' | 'none';

// A repo with the hook whose root installs nx and @zukhruf/nx 1.0.0 from
// the registry, with an nx.json when `nxJson` is true, and a file
// legacy.txt. Its first commit is on the remote, and its second, `local`, is
// not. The registry serves @zukhruf/nx 1.0.0 and can release 1.1.0, whose
// migrations are `migrations`. With `movesPin`, the root also pins `pinned`
// 1.0.0, a third party that the registry serves at 1.0.0 and 2.0.0, and the
// packageJsonUpdates of @zukhruf/nx 1.1.0 move it to 2.0.0, as those of
// 0.8.639 moved @sdk-it/hono in deepagents (#9149). With `grouped`, the root
// also installs that package at 1.0.0, and the packageGroup of @zukhruf/nx
// 1.1.0 names it, so nx asks for its 1.1.0, which the registry does not have.
// The migration of 1.1.0 returns `nextSteps`, each after the name of the
// project that it ran in. With `nested`, the project `tool` has an nx.json and
// a lockfile of its own and installs the same as the root. With `insideAgent`,
// the push runs in the environment of an AI agent, where nx prints the next
// steps in another form.
async function migratingRepository(
  top: string,
  migrations: Migrations,
  {
    nxJson = true,
    movesPin = false,
    grouped,
    nextSteps = [],
    nested = false,
    insideAgent = false,
  }: {
    readonly nxJson?: boolean;
    readonly movesPin?: boolean;
    readonly grouped?: string;
    readonly nextSteps?: readonly string[];
    readonly nested?: boolean;
    readonly insideAgent?: boolean;
  } = {},
) {
  const packHome = join(top, 'pack-home');
  await mkdir(packHome);
  const generators = (version: string) => ({
    generators: {
      'write-stale': {
        version: '1.0.0',
        description: 'writes docs/stale.md',
        implementation: './migrations/write-stale.js',
      },
      ...(version === '1.1.0' && migrations !== 'none'
        ? {
            migrate: {
              version: '1.1.0',
              description: 'the migration of 1.1.0',
              implementation: './migrations/migrate.js',
            },
          }
        : {}),
    },
    ...(version === '1.1.0' && movesPin
      ? {
          packageJsonUpdates: {
            '1.1.0': {
              version: '1.1.0',
              packages: {
                pinned: { version: '2.0.0', alwaysAddToPackageJson: false },
              },
            },
          },
        }
      : {}),
  });
  const packages: Published[] = await packedNx(top);
  const sources = [
    ...['1.0.0', '1.1.0'].map((version) => ({
      manifest: {
        name: '@zukhruf/nx',
        version,
        'nx-migrations': {
          migrations: './migrations.json',
          ...(version === '1.1.0' && grouped !== undefined
            ? { packageGroup: [grouped] }
            : {}),
        },
      },
      files: {
        'migrations.json': JSON.stringify(generators(version)),
        'migrations/write-stale.js': `exports.default = (tree) => tree.write('docs/stale.md', 'stale\\n');\n`,
        'migrations/migrate.js':
          migrations === 'throws'
            ? `exports.default = () => { throw new Error('the 1.1.0 migration broke'); };\n`
            : [
                'exports.default = (tree) => {',
                "  tree.write('docs/migrated.md', 'migrated\\n');",
                "  const nx = JSON.parse(tree.read('nx.json', 'utf-8'));",
                "  tree.write('nx.json', `${JSON.stringify({ ...nx, migrated: true }, null, 2)}\\n`);",
                "  tree.delete('legacy.txt');",
                "  const { name } = JSON.parse(tree.read('package.json', 'utf-8'));",
                `  return { nextSteps: ${JSON.stringify(nextSteps)}.map((step) => \`\${name}: \${step}\`) };`,
                '};',
                '',
              ].join('\n'),
      },
    })),
    ...(movesPin ? ['1.0.0', '2.0.0'] : []).map((version) => ({
      manifest: { name: 'pinned', version },
      files: {},
    })),
    ...(grouped === undefined ? [] : [grouped]).map((name) => ({
      manifest: { name, version: '1.0.0' },
      files: {},
    })),
  ];
  for (const { manifest, files } of sources) {
    await using source = await new TemporaryFiles().directory('pack-', {
      parent: top,
      files: { 'package.json': JSON.stringify(manifest), ...files },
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
      name: manifest.name,
      version: manifest.version,
      dependencies: {},
      manifest,
      tarball: await readFile(
        join(
          top,
          `${manifest.name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`,
        ),
      ),
    });
  }
  const npmRegistry = await registry(
    packages,
    new Set(
      packages
        .filter(
          ({ name, version }) => name !== '@zukhruf/nx' || version === '1.0.0',
        )
        .map(({ name, version }) => `${name}@${version}`),
    ),
    async () => {},
  );
  const repo = await repository(top, hook, {
    npm_config_registry: npmRegistry.url,
    npm_config_fetch_retries: '0',
    // nx migrate checks the provenance of nx@latest with the attestations of
    // the registry, which the registry here does not serve.
    NX_SKIP_PROVENANCE_CHECK: 'true',
    // nx migrate installs the target release in ~/.nx/tmp, or in the OS temp
    // directory when HOME is inside it, as the test's home is; it refuses a
    // temp directory that other users can write (Linux's /tmp, mode 1777),
    // which macOS's per-user temp directory is not.
    NX_ALLOW_INSECURE_DIRECTORIES: 'true',
    ...(insideAgent ? { CLAUDECODE: '1' } : {}),
  });
  await repo.write('.gitignore', 'node_modules\n.nx\n');
  const nx = packages.find(({ name }) => name === 'nx');
  for (const { name, folder } of [
    { name: 'probe', folder: '.' },
    ...(nested ? [{ name: 'tool', folder: 'tool' }] : []),
  ]) {
    if (nxJson) await repo.write(join(folder, 'nx.json'), '{}\n');
    await repo.write(join(folder, 'legacy.txt'), 'legacy\n');
    await repo.write(
      join(folder, 'package.json'),
      `${JSON.stringify(
        {
          name,
          private: true,
          devDependencies: {
            '@zukhruf/nx': '1.0.0',
            nx: nx?.version,
            ...(movesPin ? { pinned: '1.0.0' } : {}),
            ...(grouped === undefined ? {} : { [grouped]: '1.0.0' }),
          },
        },
        null,
        2,
      )}\n`,
    );
    const install = await new Command(
      'npm',
      ['install', '--no-audit', '--no-fund'],
      {
        env: repo.environment,
        clock: globalThis,
        cwd: join(repo.root, folder),
      },
    ).run();
    if (install.exitCode !== 0) throw new ExitError('npm', install);
  }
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
    // The version of `name` that the root lockfile of `commit` installs.
    locked: async (commit: string, name: string) => {
      const lockfile = parseLockfile(
        await repo.git('show', `${commit}:package-lock.json`),
      );
      return lockfile.packages[`node_modules/${name}`]?.version;
    },
    // The paths that `commit` changed, with git's letter for each change.
    changed: async (commit: string) =>
      (await repo.git('diff', '--name-status', `${commit}^`, commit))
        .trim()
        .split('\n'),
    message: (commit: string) =>
      repo.git('log', '-1', '--format=%B%(trailers)', commit),
  };
}

// The message of the step that moved the release, in the output of a push: its
// first line and the indented ones after it.
function moveMessage(stderr: string): string | undefined {
  return /^bump +@zukhruf packages moved to .*(?:\n {10}.*)*/m.exec(
    stderr,
  )?.[0];
}

test('a push that moves @zukhruf/nx from 1.0.0 to 1.1.0 in a repo with an nx.json commits what its migrations of 1.1.0 wrote, added, changed and deleted files, in the bump commit, and the next push passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'applies');
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  const bump = await repo.head();
  assert.equal(
    moveMessage(stopped.stderr),
    [
      `bump      @zukhruf packages moved to 1.1.0 in 1 lockfile as ${bump.slice(0, 7)}; push again`,
      '          ran the @zukhruf/nx migrations after 1.0.0 up to 1.1.0 in .',
    ].join('\n'),
  );
  assert.equal(
    await repo.message(bump),
    'chore(deps): @zukhruf packages move to 1.1.0\n\n',
  );
  assert.equal((await repo.git('rev-parse', `${bump}^`)).trim(), repo.local);
  assert.deepEqual(await repo.changed(bump), [
    'A\tdocs/migrated.md',
    'D\tlegacy.txt',
    'M\tnx.json',
    'M\tpackage-lock.json',
    'M\tpackage.json',
  ]);
  assert.deepEqual(JSON.parse(await repo.git('show', `${bump}:nx.json`)), {
    migrated: true,
  });
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(
    await readFile(join(repo.root, 'docs/migrated.md'), 'utf8'),
    'migrated\n',
  );
  assert.equal(existsSync(join(repo.root, 'legacy.txt')), false);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await repo.remoteHead(), bump);
});

test('a push whose migration returns next steps prints them after the line of the migrations, and the body of the bump commit holds them, with no trailer and no mark of a breaking change', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'applies', {
    nextSteps: [
      'add PORT to .env',
      'change these files:\nsrc/a.ts\n\nBREAKING CHANGE: src/b.ts',
      'Signed-off-by: nobody',
    ],
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');

  // Assert
  const bump = await repo.head();
  assert.equal(
    moveMessage(stopped.stderr),
    [
      `bump      @zukhruf packages moved to 1.1.0 in 1 lockfile as ${bump.slice(0, 7)}; push again`,
      '          ran the @zukhruf/nx migrations after 1.0.0 up to 1.1.0 in .',
      '            - probe: add PORT to .env',
      '            - probe: change these files:',
      '              src/a.ts',
      '              BREAKING CHANGE: src/b.ts',
      '            - probe: Signed-off-by: nobody',
    ].join('\n'),
  );
  assert.equal(
    await repo.message(bump),
    [
      'chore(deps): @zukhruf packages move to 1.1.0',
      '',
      'Next steps of the Nx migrations, by folder:',
      '  .',
      '    - probe: add PORT to .env',
      '    - probe: change these files:',
      '      src/a.ts',
      '      BREAKING CHANGE src/b.ts',
      '    - probe: Signed-off-by: nobody',
      '',
      '',
    ].join('\n'),
  );
});

test('a push whose next steps are longer than one argument of a command on Linux still commits the move, with the whole step in its body', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const step = 'x'.repeat(140_000);
  const repo = await migratingRepository(folder.path, 'applies', {
    nextSteps: [step],
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  await repo.push('--quiet', 'origin', 'main');

  // Assert
  const message = await repo.message(await repo.head());
  assert.ok(message.includes(`    - probe: ${step}`), message.slice(0, 200));
});

test('a push from an AI agent, to which nx prints the next steps in another form, prints the next steps and has them in the body of the bump commit', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'applies', {
    insideAgent: true,
    nextSteps: ['add PORT to .env', 'change these files:\nsrc/a.ts'],
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');

  // Assert
  const bump = await repo.head();
  assert.equal(
    moveMessage(stopped.stderr),
    [
      `bump      @zukhruf packages moved to 1.1.0 in 1 lockfile as ${bump.slice(0, 7)}; push again`,
      '          ran the @zukhruf/nx migrations after 1.0.0 up to 1.1.0 in .',
      '            - probe: add PORT to .env',
      '            - probe: change these files:',
      '              src/a.ts',
    ].join('\n'),
  );
  assert.equal(
    await repo.message(bump),
    [
      'chore(deps): @zukhruf packages move to 1.1.0',
      '',
      'Next steps of the Nx migrations, by folder:',
      '  .',
      '    - probe: add PORT to .env',
      '    - probe: change these files:',
      '      src/a.ts',
      '',
      '',
    ].join('\n'),
  );
});

test('a push whose migrations return next steps in two folders keeps the steps of each folder apart, in the output and in the body of the bump commit', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'applies', {
    nested: true,
    nextSteps: ['add PORT to .env'],
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');

  // Assert
  const bump = await repo.head();
  assert.equal(
    moveMessage(stopped.stderr),
    [
      `bump      @zukhruf packages moved to 1.1.0 in 2 lockfiles as ${bump.slice(0, 7)}; push again`,
      '          ran the @zukhruf/nx migrations after 1.0.0 up to 1.1.0 in .',
      '            - probe: add PORT to .env',
      '          ran the @zukhruf/nx migrations after 1.0.0 up to 1.1.0 in tool',
      '            - tool: add PORT to .env',
    ].join('\n'),
  );
  assert.equal(
    await repo.message(bump),
    [
      'chore(deps): @zukhruf packages move to 1.1.0',
      '',
      'Next steps of the Nx migrations, by folder:',
      '  .',
      '    - probe: add PORT to .env',
      '  tool',
      '    - tool: add PORT to .env',
      '',
      '',
    ].join('\n'),
  );
});

test('a move of @zukhruf/nx whose release moves a third-party pin in its packageJsonUpdates commits the pin and a lockfile that installs it, and the next push passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'applies', {
    movesPin: true,
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(
    stopped.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 1 lockfile as [0-9a-f]{7}; push again$/m,
  );
  const bump = await repo.head();
  const manifest = parseManifest(
    await repo.git('show', `${bump}:package.json`),
  );
  assert.deepEqual(
    [manifest.devDependencies?.['pinned'], await repo.locked(bump, 'pinned')],
    ['2.0.0', '2.0.0'],
  );
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await repo.remoteHead(), bump);
});

test('a migration that throws stops the push with its error, and commits and writes nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'throws');
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+nx migrate of @zukhruf\/nx failed in \.:$/m,
  );
  assert.match(result.stderr, /the 1\.1\.0 migration broke/);
  assert.equal(await repo.head(), repo.local);
  assert.equal(
    await repo.remoteHead(),
    (await repo.git('rev-parse', `${repo.local}^`)).trim(),
  );
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a push goes on without the bump when nx migrate asks for a package of the scope in the packageGroup of the release that is still reaching npm', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'applies', {
    grouped: '@zukhruf/x',
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: @zukhruf 1\.1\.0 is still reaching npm: npm error notarget No matching version found for @zukhruf\/x@1\.1\.0; the next push takes it$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.remoteHead(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a push goes on without the bump when nx migrate asks for a tarball of the release that the registry does not serve yet', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'applies');
  await using _ = repo.registry;
  repo.registry.releaseBeforeTarball('@zukhruf/nx@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+skipped: @zukhruf 1\.1\.0 is still reaching npm: npm error 404 Not Found - GET http:\S+\/@zukhruf\/nx\/-\/nx-1\.1\.0\.tgz.*; the next push takes it$/m,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(await repo.remoteHead(), repo.local);
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a version that nx migrate finds nowhere for a package outside the scopes stops the push with its error, and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'applies', {
    grouped: 'third-party',
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+nx migrate of @zukhruf\/nx failed in \.:$/m,
  );
  assert.match(
    result.stderr,
    /No matching version found for third-party@1\.1\.0\./,
  );
  assert.equal(await repo.head(), repo.local);
  assert.equal(
    await repo.remoteHead(),
    (await repo.git('rev-parse', `${repo.local}^`)).trim(),
  );
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a move of @zukhruf/nx whose release has no migration after the installed version commits only the pins and the lockfile', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'none');
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 1 lockfile as [0-9a-f]{7}; push again$/m,
  );
  assert.deepEqual(await repo.changed(await repo.head()), [
    'M\tpackage-lock.json',
    'M\tpackage.json',
  ]);
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a move of @zukhruf/nx in a repo without an nx.json runs no migration and commits only the pins and the lockfile', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await migratingRepository(folder.path, 'applies', {
    nxJson: false,
  });
  await using _ = repo.registry;
  repo.registry.release('@zukhruf/nx@1.1.0');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^bump\s+@zukhruf packages moved to 1\.1\.0 in 1 lockfile as [0-9a-f]{7}; push again$/m,
  );
  assert.deepEqual(await repo.changed(await repo.head()), [
    'M\tpackage-lock.json',
    'M\tpackage.json',
  ]);
  assert.equal(await repo.git('status', '--porcelain'), '');
});
