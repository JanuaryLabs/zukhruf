import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { repository } from './testing/pre-push-repository.ts';

const hook = `import { MergeUpstream, prePush } from '@zukhruf/git-hooks';
await prePush([new MergeUpstream()]);
`;

// The hook, after a step that prints the number of lines that git gave it.
const countingHook = `import { MergeUpstream, Step, prePush } from '@zukhruf/git-hooks';
class Lines extends Step {
  name = 'lines';
  async run(push) {
    return this.pass(\`\${push.updates.length} lines\`);
  }
}
await prePush([new Lines(), new MergeUpstream()]);
`;

// A repo with `hook` whose first commit, with `a.txt`, is on the remote, and
// `peer`, a clone of the remote beside it, where another checkout commits and
// pushes without a hook.
async function upstreamRepository(top: string, withHook = hook) {
  const repo = await repository(top, withHook);
  await repo.write('.gitignore', 'node_modules\n');
  await repo.write('a.txt', 'a\n');
  await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main');
  const peer = join(top, 'peer');
  await repo.gitIn(top, 'clone', '--quiet', repo.remote, peer);
  return {
    ...repo,
    peer,
    head: async () => (await repo.git('rev-parse', 'main')).trim(),
    remoteHead: async () =>
      (await repo.gitIn(repo.remote, 'rev-parse', 'main')).trim(),
    read: (path: string) => readFile(join(repo.root, path), 'utf8'),
    // Writes files in the peer clone.
    async peerWrite(path: string, content: string) {
      await mkdir(dirname(join(peer, path)), { recursive: true });
      await writeFile(join(peer, path), content);
    },
    // Commits everything in the peer clone and pushes it to the remote.
    async peerPush(message: string) {
      await repo.gitIn(peer, 'add', '--all');
      await repo.gitIn(peer, 'commit', '--quiet', '-m', message);
      await repo.gitIn(peer, 'push', '--quiet', 'origin', 'main');
      return (await repo.gitIn(peer, 'rev-parse', 'HEAD')).trim();
    },
  };
}

test('a push of a branch that has each commit of its remote branch passes and pushes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^pull\s+up to date with origin\/main$/m);
  assert.equal(await repo.head(), local);
  assert.equal(await repo.remoteHead(), local);
});

test('a push of a tag only, while the branch of HEAD is behind its remote branch, skips the step and pushes the tag', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('c.txt', 'c\n');
  await repo.peerPush('peer');
  const local = await repo.head();
  await repo.git('tag', 'kept');

  // Act
  const result = await repo.push('--quiet', 'origin', 'refs/tags/kept');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^pull\s+skipped: the push does not send main$/m);
  assert.equal(await repo.head(), local);
  assert.equal(
    (await repo.gitIn(repo.remote, 'rev-parse', 'refs/tags/kept')).trim(),
    local,
  );
});

test('a push of a branch behind its remote branch merges it as git pull does, places the incoming file, stops the push once, and the next push sends the merge', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('peer.txt', 'from the peer\n');
  const incoming = await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  const sha =
    /^pull\s+merged 1 commit from origin\/main as ([0-9a-f]{7}); push again$/m.exec(
      stopped.stderr,
    )?.[1];
  if (sha === undefined) throw new Error(stopped.stderr);
  const merge = await repo.head();
  assert.ok(merge.startsWith(sha));
  assert.equal(
    (await repo.git('rev-list', '--parents', '--max-count=1', merge)).trim(),
    `${merge} ${local} ${incoming}`,
  );
  assert.equal(
    (await repo.git('log', '-1', '--format=%s', merge)).trim(),
    `Merge branch 'main' of ${repo.remote.replace(/\.git$/, '')}`,
  );
  assert.equal(await repo.read('peer.txt'), 'from the peer\n');
  assert.equal(await repo.read('b.txt'), 'b\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stderr, /^pull\s+up to date with origin\/main$/m);
  assert.equal(await repo.remoteHead(), merge);
});

test('a push of a branch behind a remote branch that the repo already fetched merges it, though git gives the hook no line for the branch', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path, countingHook);
  await repo.peerWrite('peer.txt', 'from the peer\n');
  const incoming = await repo.peerPush('peer');
  await repo.git('fetch', '--quiet', 'origin');
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(stopped.stderr, /^lines\s+0 lines$/m);
  assert.match(
    stopped.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  const merge = await repo.head();
  assert.equal(
    (await repo.git('rev-list', '--parents', '--max-count=1', merge)).trim(),
    `${merge} ${local} ${incoming}`,
  );
  assert.equal(await repo.read('peer.txt'), 'from the peer\n');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await repo.remoteHead(), merge);
});

test('a push of a branch whose merge with its remote branch conflicts stops, names the file, and leaves HEAD, the index and the working tree without a merge in progress', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('a.txt', 'the peer\n');
  const incoming = await repo.peerPush('peer');
  await repo.write('a.txt', 'local\n');
  const local = await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+origin\/main has 1 commit that main lacks, and the merge conflicts in these files, so nothing is written; run git pull --no-rebase, resolve them, commit, and push again:\n\s+a\.txt$/m,
  );
  assert.equal(await repo.head(), local);
  assert.equal(await repo.read('a.txt'), 'local\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(existsSync(join(repo.root, '.git/MERGE_HEAD')), false);
  assert.equal(await repo.remoteHead(), incoming);
});

test('a file that the merge changes, with an edit that is not committed, stops the push, names the file, and commits nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('a.txt', 'the peer\n');
  await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');
  await repo.write('a.txt', 'an edit of another session\n');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+origin\/main has commits that main lacks, but the merge changes these files, which have changes that are not committed; commit or drop them, then push again:\n\s+a\.txt$/m,
  );
  assert.equal(await repo.head(), local);
  assert.equal(await repo.read('a.txt'), 'an edit of another session\n');
  assert.equal(await repo.git('status', '--porcelain'), ' M a.txt\n');
});

test('a fetch that fails skips the step, and the push goes on', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  // The push reaches the remote; the fetch reaches no repo.
  await repo.git('config', 'remote.origin.pushurl', repo.remote);
  await repo.git(
    'config',
    'remote.origin.url',
    join(folder.path, 'missing.git'),
  );
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+skipped: git fetch of origin\/main failed; the push goes on: .+/m,
  );
  assert.equal(await repo.head(), local);
  assert.equal(await repo.remoteHead(), local);
});

test('a merge that brings a changed lockfile installs it in its folder of the working tree', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  // A dependency on a folder of the repo installs without a registry.
  await repo.peerWrite(
    'shared/package.json',
    JSON.stringify({ name: 'shared', version: '1.0.0' }),
  );
  await repo.peerWrite(
    'package.json',
    `${JSON.stringify({ name: 'probe', private: true, type: 'module', dependencies: { shared: 'file:shared' } }, null, 2)}\n`,
  );
  const npm = await new Command(
    'npm',
    ['install', '--offline', '--no-audit', '--no-fund'],
    { env: repo.environment, clock: globalThis, cwd: repo.peer },
  ).run();
  if (npm.exitCode !== 0) throw new ExitError('npm', npm);
  await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  assert.doesNotMatch(result.stderr, /npm could not install/);
  assert.ok(existsSync(join(repo.root, 'package-lock.json')));
  assert.ok(
    (await lstat(join(repo.root, 'node_modules/shared'))).isSymbolicLink(),
  );
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a merge that brings a changed lockfile with patchedDependencies installs the dependency patched in the working tree', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  // npm@latest, as CI installs: npm 11, which the PATH can hold first, does
  // not apply the patch, and writes no `patched` entry in the lockfile.
  const npm = async (...args: string[]) => {
    const run = await new Command(
      'npx',
      ['--yes', 'npm@latest', ...args, '--no-audit', '--no-fund'],
      { env: repo.environment, clock: globalThis, cwd: repo.peer },
    ).run();
    if (run.exitCode !== 0) throw new ExitError('npm', run);
  };
  // npm patches only a dependency from a registry, so the lockfile resolves
  // probe-dep from the default registry; its tarball is in the npm cache of
  // the .npmrc, which npm reads by the integrity of the lockfile, so no
  // install fetches it.
  const source = join(folder.path, 'probe-dep');
  await mkdir(source);
  await writeFile(
    join(source, 'package.json'),
    JSON.stringify({ name: 'probe-dep', version: '1.0.0', main: 'index.js' }),
  );
  await writeFile(join(source, 'index.js'), "exports.v = 'original';\n");
  const pack = await new Command(
    'npm',
    ['pack', '--offline', '--pack-destination', folder.path],
    { env: repo.environment, clock: globalThis, cwd: source },
  ).run();
  if (pack.exitCode !== 0) throw new ExitError('npm pack', pack);
  const tarball = join(folder.path, 'probe-dep-1.0.0.tgz');
  await repo.peerWrite('.npmrc', `cache=${join(folder.path, 'npm-cache')}\n`);
  await npm('cache', 'add', tarball);
  await repo.peerWrite(
    'package.json',
    `${JSON.stringify({
      name: 'probe',
      private: true,
      type: 'module',
      dependencies: { 'probe-dep': '1.0.0' },
      patchedDependencies: {
        'probe-dep@1.0.0': 'patches/probe-dep@1.0.0.patch',
      },
    })}\n`,
  );
  await repo.peerWrite(
    'patches/probe-dep@1.0.0.patch',
    "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-exports.v = 'original';\n+exports.v = 'patched';\n",
  );
  await repo.peerWrite(
    'package-lock.json',
    `${JSON.stringify({
      name: 'probe',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'probe', dependencies: { 'probe-dep': '1.0.0' } },
        'node_modules/probe-dep': {
          version: '1.0.0',
          resolved:
            'https://registry.npmjs.org/probe-dep/-/probe-dep-1.0.0.tgz',
          integrity: `sha512-${hash('sha512', await readFile(tarball), 'base64')}`,
        },
      },
    })}\n`,
  );
  // npm records the hash of the patch in the lockfile.
  await npm('install', '--offline');
  await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  assert.doesNotMatch(result.stderr, /npm could not install/);
  assert.equal(
    await repo.read('node_modules/probe-dep/index.js'),
    "exports.v = 'patched';\n",
  );
});

test('a merge that brings a lockfile whose tarball npm cannot fetch keeps the packages of node_modules, and names the failure and the install to run', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  // The registry of the .npmrc, which answers 404 for every tarball, as
  // npm's CDN does for some seconds after a publish. The hook installs with
  // `npx npm@latest`, which asks this registry for npm: its packument and
  // tarballs come from npmjs, as in newest-release.test.ts.
  await using registry = createServer((request, response) => {
    const path = request.url ?? '';
    if (path === '/npm' || path.startsWith('/npm/-/')) {
      response.statusCode = 302;
      response.setHeader('location', `https://registry.npmjs.org${path}`);
      response.end();
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  await new Promise<void>((resolve) => {
    registry.listen(0, '127.0.0.1', resolve);
  });
  const address = registry.address();
  if (typeof address !== 'object' || address === null)
    throw new TypeError('The registry listens on no port');
  // probe-dep 1.0.0 is in the npm cache of the .npmrc, which npm reads by the
  // integrity of the lockfile, so its install fetches nothing; 1.1.0 is not.
  const pack = async (version: string) => {
    const source = join(folder.path, `probe-dep-${version}`);
    await mkdir(source);
    await writeFile(
      join(source, 'package.json'),
      JSON.stringify({ name: 'probe-dep', version }),
    );
    const run = await new Command(
      'npm',
      ['pack', '--offline', '--pack-destination', folder.path],
      { env: repo.environment, clock: globalThis, cwd: source },
    ).run();
    if (run.exitCode !== 0) throw new ExitError('npm pack', run);
    return join(folder.path, `probe-dep-${version}.tgz`);
  };
  const locked = async (cwd: string, version: string, tarball: string) => {
    await writeFile(
      join(cwd, 'package.json'),
      `${JSON.stringify({ name: 'probe', private: true, type: 'module', dependencies: { 'probe-dep': version } })}\n`,
    );
    await writeFile(
      join(cwd, 'package-lock.json'),
      `${JSON.stringify({
        name: 'probe',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'probe', dependencies: { 'probe-dep': version } },
          'node_modules/probe-dep': {
            version,
            resolved: `http://127.0.0.1:${address.port}/probe-dep/-/probe-dep-${version}.tgz`,
            integrity: `sha512-${hash('sha512', await readFile(tarball), 'base64')}`,
          },
        },
      })}\n`,
    );
  };
  const installed = await pack('1.0.0');
  const incoming = await pack('1.1.0');
  await repo.write(
    '.npmrc',
    `registry=http://127.0.0.1:${address.port}/\ncache=${join(folder.path, 'npm-cache')}\nfetch-retries=0\n`,
  );
  const npm = async (...args: string[]) => {
    const run = await new Command(
      'npm',
      [...args, '--offline', '--no-audit', '--no-fund'],
      { env: repo.environment, clock: globalThis, cwd: repo.root },
    ).run();
    if (run.exitCode !== 0) throw new ExitError('npm', run);
  };
  await npm('cache', 'add', installed);
  await locked(repo.root, '1.0.0', installed);
  await npm('ci');
  await repo.commit('probe-dep 1.0.0');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.gitIn(repo.peer, 'pull', '--quiet', '--no-rebase');
  await locked(repo.peer, '1.1.0', incoming);
  await repo.peerPush('probe-dep 1.1.0');
  await repo.write('b.txt', 'b\n');
  await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  const probeDep: unknown = JSON.parse(
    await repo.read('node_modules/probe-dep/package.json'),
  );
  assert.equal(Reflect.get(Object(probeDep), 'version'), '1.0.0');
  assert.match(
    result.stderr,
    /^\s+npm could not install package-lock\.json, so node_modules keeps the packages it held before; when the cause below is fixed, run `npx --yes npm@latest ci --include=dev` in \.:$/m,
  );
  assert.match(
    result.stderr,
    /404 Not Found - GET http:\/\/127\.0\.0\.1:\d+\/probe-dep\/-\/probe-dep-1\.1\.0\.tgz/,
  );
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a push of a branch that is an ancestor of its remote branch fast-forwards to it as git pull does, without a merge commit', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('peer.txt', 'from the peer\n');
  const incoming = await repo.peerPush('peer');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const again = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(
    stopped.stderr,
    /^pull\s+fast-forwarded 1 commit from origin\/main to [0-9a-f]{7}; push again$/m,
  );
  assert.equal(await repo.head(), incoming);
  assert.equal(await repo.read('peer.txt'), 'from the peer\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await repo.remoteHead(), incoming);
});

test('a remote branch that was replaced by a history that shares no commit with the branch stops the push, says the remote history was rewritten, and writes nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  // The same tree, in a commit with no parent: a rewrite of the history.
  const tree = (await repo.gitIn(repo.peer, 'rev-parse', 'HEAD^{tree}')).trim();
  const orphan = (
    await repo.gitIn(repo.peer, 'commit-tree', tree, '-m', 'first, rewritten')
  ).trim();
  await repo.gitIn(
    repo.peer,
    'push',
    '--quiet',
    '--force',
    'origin',
    `${orphan}:refs/heads/main`,
  );
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+origin\/main shares no history with main: the remote history was rewritten\. Merging would bring the old history back; move this checkout onto origin\/main instead \(re-sync\)\.$/m,
  );
  assert.equal(await repo.head(), local);
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(existsSync(join(repo.root, '.git/MERGE_HEAD')), false);
  assert.equal(await repo.remoteHead(), orphan);
});

test('a remote branch that dropped a pushed commit of the branch for a rewrite of it stops the push, counts the dropped commit, and writes nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.write('b.txt', 'b\n');
  const second = await repo.commit('second');
  await repo.git('push', '--quiet', 'origin', 'main');
  // The peer rewrites `second`: the same patch on the same parent, with
  // another message, as a rewrite of the author gives another commit.
  await repo.gitIn(repo.peer, 'fetch', '--quiet', 'origin');
  const twin = (
    await repo.gitIn(
      repo.peer,
      'commit-tree',
      `${second}^{tree}`,
      '-p',
      `${second}^`,
      '-m',
      'second, rewritten',
    )
  ).trim();
  await repo.gitIn(
    repo.peer,
    'push',
    '--quiet',
    '--force',
    'origin',
    `${twin}:refs/heads/main`,
  );
  await repo.write('c.txt', 'c\n');
  const local = await repo.commit('third');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+main holds 1 commit that origin\/main dropped or rewrote: the remote history was rewritten\. Merging would bring the old history back; move this checkout onto origin\/main instead \(re-sync\)\.$/m,
  );
  assert.equal(await repo.head(), local);
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.remoteHead(), twin);
});

// git in `cwd` with the environment of the repo and `extra`, such as an
// author date of its own.
async function gitWith(
  repo: { readonly environment: NodeJS.ProcessEnv },
  cwd: string,
  extra: Readonly<Record<string, string>>,
  ...args: string[]
): Promise<string> {
  const run = await new Command('git', args, {
    env: { ...repo.environment, ...extra },
    clock: globalThis,
    cwd,
  }).run();
  if (run.exitCode !== 0) throw new ExitError('git', run);
  return run.stdout;
}

// The owner squashes two pushed commits into one on the same base and
// force-pushes it: the merge base stays, and no patch of the old commits is
// on the remote.
async function squashedRemote(top: string) {
  const repo = await upstreamRepository(top);
  await repo.write('b.txt', 'b\n');
  await repo.commit('old 1');
  await repo.write('c.txt', 'c\n');
  const old = await repo.commit('old 2');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.gitIn(repo.peer, 'fetch', '--quiet', 'origin');
  const squashed = (
    await repo.gitIn(
      repo.peer,
      'commit-tree',
      `${old}^{tree}`,
      '-p',
      `${old}~2`,
      '-m',
      'squashed',
    )
  ).trim();
  await repo.gitIn(
    repo.peer,
    'push',
    '--quiet',
    '--force',
    'origin',
    `${squashed}:refs/heads/main`,
  );
  await repo.write('d.txt', 'd\n');
  const local = await repo.commit('new local');
  return { repo, squashed, local };
}

test('a remote branch rewritten by a squash that keeps the merge base stops the push, counts the dropped commits, and writes nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const { repo, squashed, local } = await squashedRemote(folder.path);

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+main holds 2 commits that origin\/main dropped or rewrote: the remote history was rewritten\. Merging would bring the old history back; move this checkout onto origin\/main instead \(re-sync\)\.$/m,
  );
  assert.equal(await repo.head(), local);
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(await repo.remoteHead(), squashed);
});

test('a squash rewrite that a plain git fetch already brought into the remote-tracking ref before the push still stops the push', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const { repo, squashed, local } = await squashedRemote(folder.path);
  // As the notice hook of a session start fetches.
  await repo.git('fetch', '--quiet', 'origin');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+main holds 2 commits that origin\/main dropped or rewrote: the remote history was rewritten\./m,
  );
  assert.equal(await repo.head(), local);
  assert.equal(await repo.remoteHead(), squashed);
});

test('a commit that reached the remote outside its remote-tracking ref and came back with a rewritten author, the same patch, author date, committer date and message, stops the push as a rewritten twin', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  const first = await repo.head();
  await repo.write('b.txt', 'b\n');
  const second = await repo.commit('second');
  // A push to the URL moves no remote-tracking ref in git 2.54, but git 2.56
  // moves the one of the remote whose URL it is, and its reflog names
  // `second`. Put the ref back and expire its reflog, so the step has no
  // reflog that names `second` in either version: the case of an expired
  // reflog that the twin rule covers.
  await repo.git('push', '--quiet', repo.remote, 'main');
  await repo.git('update-ref', 'refs/remotes/origin/main', first);
  await repo.git(
    'reflog',
    'expire',
    '--expire=now',
    '--expire-unreachable=now',
    'refs/remotes/origin/main',
  );
  assert.equal(
    (await repo.git('rev-parse', 'refs/remotes/origin/main')).trim(),
    first,
  );
  assert.doesNotMatch(
    await repo.git('reflog', 'show', '--format=%H', 'origin/main'),
    new RegExp(second),
  );
  await repo.gitIn(repo.peer, 'fetch', '--quiet', 'origin');
  const [authored = '', committed = ''] = (
    await repo.git('log', '-1', '--format=%ad%n%cd', '--date=raw', second)
  )
    .trim()
    .split('\n');
  // As filter-repo rewrites an address: both dates stay.
  const twin = (
    await gitWith(
      repo,
      repo.peer,
      {
        GIT_AUTHOR_DATE: authored,
        GIT_COMMITTER_DATE: committed,
        GIT_AUTHOR_EMAIL: 'rewritten@example.com',
      },
      'commit-tree',
      `${second}^{tree}`,
      '-p',
      `${second}^`,
      '-m',
      'second',
    )
  ).trim();
  await repo.gitIn(
    repo.peer,
    'push',
    '--quiet',
    '--force',
    'origin',
    `${twin}:refs/heads/main`,
  );
  await repo.write('c.txt', 'c\n');
  const local = await repo.commit('third');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+main holds 1 commit that origin\/main dropped or rewrote: the remote history was rewritten\./m,
  );
  assert.equal(await repo.head(), local);
  assert.equal(await repo.remoteHead(), twin);
});

test('two checkouts that make the same change by themselves, with other author dates, merge as git pull does', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('a.txt', 'a\nbumped\n');
  await repo.gitIn(repo.peer, 'add', '--all');
  await gitWith(
    repo,
    repo.peer,
    { GIT_AUTHOR_DATE: '@1700000000 +0000' },
    'commit',
    '--quiet',
    '-m',
    'chore: bump',
  );
  await repo.gitIn(repo.peer, 'push', '--quiet', 'origin', 'main');
  await repo.write('a.txt', 'a\nbumped\n');
  await repo.git('add', '--all');
  await gitWith(
    repo,
    repo.root,
    { GIT_AUTHOR_DATE: '@1700000100 +0000' },
    'commit',
    '--quiet',
    '--no-verify',
    '-m',
    'chore: bump',
  );
  await repo.write('b.txt', 'b\n');
  await repo.commit('feat: my own work');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  assert.equal(await repo.read('a.txt'), 'a\nbumped\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a merge of more incoming paths than fit in the arguments of one program places every file', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  // 4000 paths of about 820 bytes: 3.3 MB, past ARG_MAX (2 MB on Linux,
  // 1 MB on macOS).
  const deep = Array.from({ length: 4 }, (_, level) =>
    String(level).repeat(200),
  ).join('/');
  await mkdir(join(repo.peer, deep), { recursive: true });
  const names = Array.from({ length: 4000 }, (_, index) => `f${index}.txt`);
  for (const name of names)
    await writeFile(join(repo.peer, deep, name), `${name}\n`);
  await repo.peerPush('many');
  await repo.write('b.txt', 'b\n');
  await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  const [first, last] = [names[0] ?? '', names.at(-1) ?? ''];
  assert.equal(await repo.read(`${deep}/${first}`), `${first}\n`);
  assert.equal(await repo.read(`${deep}/${last}`), `${last}\n`);
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('an incoming change of a link and of a dangling link places both links, as git writes them', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await symlink('a.txt', join(repo.root, 'link'));
  await symlink('missing', join(repo.root, 'dangling'));
  await repo.commit('links');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.gitIn(repo.peer, 'pull', '--quiet', '--ff-only', 'origin', 'main');
  await rm(join(repo.peer, 'link'));
  await symlink('b.txt', join(repo.peer, 'link'));
  await rm(join(repo.peer, 'dangling'));
  await symlink('gone', join(repo.peer, 'dangling'));
  await repo.peerWrite('other.txt', 'other\n');
  await repo.peerPush('retarget');
  await repo.write('c.txt', 'c\n');
  await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  assert.equal(await readlink(join(repo.root, 'link')), 'b.txt');
  assert.equal(await readlink(join(repo.root, 'dangling')), 'gone');
  assert.equal(await repo.read('other.txt'), 'other\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('an incoming bump of a submodule gitlink stages the new commit and leaves the folder of the submodule alone', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  const first = await repo.head();
  // A submodule that is not checked out: its folder is empty, as git clone
  // without --recurse-submodules leaves it.
  await repo.git('update-index', '--add', '--cacheinfo', `160000,${first},sub`);
  await mkdir(join(repo.root, 'sub'));
  await repo.git('commit', '--quiet', '--no-verify', '-m', 'submodule');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.gitIn(repo.peer, 'pull', '--quiet', '--ff-only', 'origin', 'main');
  const bumped = await repo.head();
  await repo.gitIn(
    repo.peer,
    'update-index',
    '--cacheinfo',
    `160000,${bumped},sub`,
  );
  await repo.peerWrite('other.txt', 'other\n');
  await repo.gitIn(repo.peer, 'add', 'other.txt');
  await repo.gitIn(repo.peer, 'commit', '--quiet', '-m', 'bump');
  await repo.gitIn(repo.peer, 'push', '--quiet', 'origin', 'main');
  await repo.write('b.txt', 'b\n');
  await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  assert.equal(
    (await repo.git('ls-files', '-s', 'sub')).trim(),
    `160000 ${bumped} 0\tsub`,
  );
  assert.deepEqual(await readdir(join(repo.root, 'sub')), []);
  assert.equal(await repo.read('other.txt'), 'other\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('an incoming file that replaces a folder of old files removes the folder and places the file', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.write('x/y.txt', 'y\n');
  await repo.commit('folder');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.gitIn(repo.peer, 'pull', '--quiet', '--ff-only', 'origin', 'main');
  await repo.gitIn(repo.peer, 'rm', '--quiet', '-r', 'x');
  await repo.peerWrite('x', 'a file now\n');
  await repo.peerPush('folder to file');
  await repo.write('b.txt', 'b\n');
  await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  assert.equal(await repo.read('x'), 'a file now\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('a merge while another git process holds the lock of the index the whole time stops the push as busy, and leaves HEAD, the index, the working tree and the lock of the other process alone', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('peer.txt', 'from the peer\n');
  await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');
  const index = await readFile(join(repo.root, '.git/index'));
  await writeFile(join(repo.root, '.git/index.lock'), 'held by another\n');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+the index is busy \(another git command holds index\.lock\); nothing was merged; push again$/m,
  );
  assert.equal(await repo.head(), local);
  assert.deepEqual(await readFile(join(repo.root, '.git/index')), index);
  assert.equal(existsSync(join(repo.root, 'peer.txt')), false);
  assert.equal(
    await readFile(join(repo.root, '.git/index.lock'), 'utf8'),
    'held by another\n',
  );
});

test('a peer that stages a change to an incoming file while the step runs keeps its index entry and its copy, and the push names both', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  // A smudge filter of peer.txt runs when the step writes the incoming file
  // into its own folder: after the files were checked, before the branch
  // moves. It writes and stages peer.txt in the repo, as another session does,
  // and gives git the incoming content.
  await repo.git(
    'config',
    'filter.peer.smudge',
    "printf 'mine\\n' > peer.txt && env -u GIT_INDEX_FILE git add peer.txt && cat",
  );
  await writeFile(
    join(repo.root, '.git/info/attributes'),
    'peer.txt filter=peer\n',
  );
  await repo.peerWrite('peer.txt', 'from the peer\n');
  const incoming = await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again\n\s+left the index entry of peer\.txt: another session staged a change to it\n\s+left the working-tree copy of peer\.txt: it has edits that are not committed$/m,
  );
  assert.equal(
    (await repo.git('rev-list', '--parents', '--max-count=1', 'HEAD')).trim(),
    `${await repo.head()} ${local} ${incoming}`,
  );
  assert.equal(await repo.read('peer.txt'), 'mine\n');
  assert.equal(await repo.git('show', ':peer.txt'), 'mine\n');
});

test('a push of the branch to a remote ref of another name skips the step, though the branch is behind its remote branch', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('peer.txt', 'from the peer\n');
  await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const result = await repo.push(
    '--quiet',
    'origin',
    'main:refs/heads/release',
  );

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+skipped: the push sends main to refs\/heads\/release, not to refs\/heads\/main$/m,
  );
  assert.equal(await repo.head(), local);
  assert.equal(
    (await repo.gitIn(repo.remote, 'rev-parse', 'release')).trim(),
    local,
  );
});

test('a push to a URL instead of a remote skips the step', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('peer.txt', 'from the peer\n');
  await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', repo.remote, 'main');

  // Assert
  assert.match(
    result.stderr,
    /^pull\s+skipped: the push names a URL, not a remote; nothing to fetch into$/m,
  );
  assert.equal(await repo.head(), local);
});

test('the merge message names the fetch URL of the remote, without the user of an scp-like URL, as git pull does', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  // An ssh command that serves the repo of the path from the folder.
  const ssh = join(folder.path, 'ssh.sh');
  await writeFile(ssh, `#!/bin/sh\ncd '${folder.path}' && exec sh -c "$2"\n`);
  await chmod(ssh, 0o755);
  await repo.git('config', 'core.sshCommand', ssh);
  await repo.git('config', 'ssh.variant', 'simple');
  await repo.git('config', 'remote.origin.url', 'git@example.com:remote.git');
  await repo.git('config', 'remote.origin.pushurl', repo.remote);
  await repo.peerWrite('peer.txt', 'from the peer\n');
  await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  assert.equal(
    (await repo.git('log', '-1', '--format=%s')).trim(),
    "Merge branch 'main' of example.com:remote",
  );
});

test('a remote branch rewound past a pushed commit that the branch still holds stops the push, though the push is a fast-forward', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  const first = await repo.head();
  await repo.write('b.txt', 'b\n');
  const second = await repo.commit('second');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.gitIn(
    repo.peer,
    'push',
    '--quiet',
    '--force',
    'origin',
    `${first}:refs/heads/main`,
  );

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+main holds 1 commit that origin\/main dropped or rewrote: the remote history was rewritten\./m,
  );
  assert.equal(await repo.head(), second);
  assert.equal(await repo.remoteHead(), first);
});

test('git push origin HEAD, for which git gives the hook the local ref HEAD, merges a branch behind its remote branch and stops the push once, as git push origin main does', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('peer.txt', 'from the peer\n');
  const incoming = await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'HEAD');
  const again = await repo.push('--quiet', 'origin', 'HEAD');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(
    stopped.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  const merge = await repo.head();
  assert.equal(
    (await repo.git('rev-list', '--parents', '--max-count=1', merge)).trim(),
    `${merge} ${local} ${incoming}`,
  );
  assert.equal(await repo.read('peer.txt'), 'from the peer\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await repo.remoteHead(), merge);
});

test('git push origin HEAD:main, for which git gives the hook the local ref HEAD, merges a branch behind its remote branch and stops the push once, as git push origin main does', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.peerWrite('peer.txt', 'from the peer\n');
  const incoming = await repo.peerPush('peer');
  await repo.write('b.txt', 'b\n');
  const local = await repo.commit('second');

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'HEAD:main');
  const again = await repo.push('--quiet', 'origin', 'HEAD:main');

  // Assert
  assert.notEqual(stopped.code, 0, stopped.stderr);
  assert.match(
    stopped.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  const merge = await repo.head();
  assert.equal(
    (await repo.git('rev-list', '--parents', '--max-count=1', merge)).trim(),
    `${merge} ${local} ${incoming}`,
  );
  assert.equal(await repo.read('peer.txt'), 'from the peer\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(await repo.remoteHead(), merge);
});

test('two cherry-picks of one commit, one in each checkout, are not rewritten twins, and merge as git pull does', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  // The fix is on a side branch of the remote that both checkouts fetch.
  await repo.gitIn(repo.peer, 'switch', '--quiet', '-c', 'side');
  await repo.peerWrite('fix.txt', 'fix\n');
  await repo.gitIn(repo.peer, 'add', '--all');
  await repo.gitIn(repo.peer, 'commit', '--quiet', '-m', 'fix: the fix');
  const fix = (await repo.gitIn(repo.peer, 'rev-parse', 'HEAD')).trim();
  await repo.gitIn(repo.peer, 'push', '--quiet', 'origin', 'side');
  await repo.gitIn(repo.peer, 'switch', '--quiet', 'main');
  await gitWith(
    repo,
    repo.peer,
    { GIT_COMMITTER_DATE: '@1700000000 +0000' },
    'cherry-pick',
    fix,
  );
  await repo.gitIn(repo.peer, 'push', '--quiet', 'origin', 'main');
  await repo.git('fetch', '--quiet', 'origin', 'side');
  await gitWith(
    repo,
    repo.root,
    { GIT_COMMITTER_DATE: '@1700000100 +0000' },
    'cherry-pick',
    fix,
  );
  await repo.write('b.txt', 'b\n');
  await repo.commit('feat: my own work');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^pull\s+merged 1 commit from origin\/main as [0-9a-f]{7}; push again$/m,
  );
  assert.equal(await repo.read('fix.txt'), 'fix\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('git push --force of an amended pushed commit skips the step and replaces the remote commit, with nothing merged', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  await repo.write('b.txt', 'tpyo\n');
  await repo.commit('feat: tpyo');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.write('b.txt', 'typo\n');
  await repo.git('add', 'b.txt');
  await repo.git(
    'commit',
    '--quiet',
    '--no-verify',
    '--amend',
    '-m',
    'feat: typo',
  );
  const amended = await repo.head();

  // Act
  const result = await repo.push('--quiet', '--force', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^pull\s+skipped: a forced push of main$/m);
  assert.equal(await repo.head(), amended);
  assert.equal(await repo.remoteHead(), amended);
});

test('git push --force of a rewound branch skips the step and rewinds the remote branch, with nothing merged', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await upstreamRepository(folder.path);
  const first = await repo.head();
  await repo.write('b.txt', 'b\n');
  await repo.commit('feat: bad');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.git('reset', '--quiet', '--hard', first);

  // Act
  const result = await repo.push('--quiet', '--force', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^pull\s+skipped: a forced push of main$/m);
  assert.equal(await repo.head(), first);
  assert.equal(await repo.remoteHead(), first);
  assert.equal(existsSync(join(repo.root, 'b.txt')), false);
});
