import assert from 'node:assert/strict';
import {
  appendFile,
  chmod,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, WorkingDirectoryError } from '@zukhruf/process';

import type { CommitMsg } from './commit-message.ts';
import { ConsumerItems } from './consumer-items.ts';
import { commitMsg } from './testing.ts';
import { hookedGit, isolatedEnvironment } from './testing/hooked-repository.ts';
import { releaseWorkspace } from './testing/release-workspace.ts';

interface Repo {
  readonly name: string;
  readonly gitCommonDirectory: string;
}

interface Item {
  readonly id: number;
  readonly gitCommonDirectory: string;
}

// A Nx workspace of npm with the published package @probe/fs, whose API
// report is packages/fs/etc/fs.api.md, and the private package @probe/tools
// with a report of its own. The PATH of the hook is `<top>/bin`, with a
// link to node and to each program that the hook starts, so no agent-backlog
// of the machine is on it, then /usr/bin and /bin; `backlog` puts an
// agent-backlog there.
async function workspace(top: string) {
  const bin = join(top, 'bin');
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  for (const tool of ['git', 'npm', 'tar']) {
    const found = await new Command('sh', ['-c', `command -v ${tool}`], {
      env: isolatedEnvironment(top),
      clock: globalThis,
    }).run();
    assert.equal(found.exitCode, 0, found.stderr);
    await symlink(found.stdout.trim(), join(bin, tool));
  }
  const repo = await releaseWorkspace(top, {
    steps: [new ConsumerItems()],
    release: { projects: ['tag:npm:public'] },
    packages: [{ name: 'fs' }, { name: 'tools', private: true }],
    files: {
      'packages/fs/src/index.ts': 'export const a = 1;\n',
      'packages/fs/etc/fs.api.md': '## API Report File for "@probe/fs"\n',
      'packages/tools/src/index.ts': 'export const b = 1;\n',
      'packages/tools/etc/tools.api.md':
        '## API Report File for "@probe/tools"\n',
    },
    environment: {
      PATH: `${bin}:/usr/bin:/bin`,
    },
  });
  return {
    ...repo,
    // The git common folder of the repo, as agent-backlog records it.
    gitCommonDirectory: await realpath(join(repo.root, '.git')),
    // Puts in `<top>/bin` an agent-backlog that has the items and the repos. It
    // answers `items list --item <ids> --json` as agent-backlog does, with the
    // items of the ids that it has, and `repos list --json` with the repos.
    async backlog(items: readonly Item[], repos: readonly Repo[] = []) {
      await writeFile(join(top, 'bin/items.json'), JSON.stringify(items));
      await writeFile(
        join(top, 'bin/repos.json'),
        JSON.stringify({ repositories: repos, pagination: { next: null } }),
      );
      await writeFile(
        join(top, 'bin/agent-backlog'),
        `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const [group, command, flag, ids, json] = process.argv.slice(2);
if (process.argv.slice(2).join(' ') === 'repos list --json') {
  process.stdout.write(readFileSync(__dirname + '/repos.json', 'utf8'));
  process.exit(0);
}
if (group !== 'items' || command !== 'list' || flag !== '--item' || json !== '--json') {
  process.stderr.write('unexpected arguments: ' + process.argv.slice(2).join(' '));
  process.exit(2);
}
const wanted = ids.split(',').map(Number);
const items = JSON.parse(readFileSync(__dirname + '/items.json', 'utf8'));
process.stdout.write(JSON.stringify({ items: items.filter((item) => wanted.includes(item.id)), pagination: { next: null } }));
`,
      );
      await chmod(join(top, 'bin/agent-backlog'), 0o755);
    },
  };
}

// A repo in `<top>/<name>` with the manifest in packages/a, as agent-backlog
// registers it.
async function consumer(
  top: string,
  name: string,
  manifest: string,
): Promise<Repo> {
  const root = join(top, name);
  await mkdir(join(root, 'packages/a'), { recursive: true });
  await writeFile(join(root, 'packages/a/package.json'), manifest);
  for (const args of [
    ['init', '--quiet'],
    ['add', '--all'],
    ['commit', '--quiet', '--message', 'base'],
  ]) {
    const run = await hookedGit(args, {
      cwd: root,
      env: isolatedEnvironment(top),
    });
    assert.equal(run.code, 0, run.stderr);
  }
  return { name, gitCommonDirectory: join(root, '.git') };
}

const acme = {
  id: 8123,
  gitCommonDirectory: '/work/acme/.git',
};
const globex = {
  id: 8124,
  gitCommonDirectory: '/work/globex/.git',
};

const asked =
  'this commit changes the public API of @probe/fs (packages/fs/etc/fs.api.md).';
const instruction =
  'File an item in each repo that must change for it and give the ids in a trailer: Consumers: #8123, #8124. A change that no repo reads, such as a new export, needs no item: say so in the trailer: Consumers: none';
const ask = `No repo on this machine uses it. ${instruction}`;

test('a commit that changes the API report of a published package and has no Consumers trailer is stopped, and the hook names the package and its report', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([acme, globex]);

  // Act
  const outcomes = await repo.commit('feat(fs): files can be moved', {
    changed: ['packages/fs/etc/fs.api.md'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} ${ask}`,
    },
  ]);
});

test('a commit that deletes the API report of a published package and has no Consumers trailer is stopped', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([acme, globex]);

  // Act
  const outcomes = await repo.commit('feat(fs)!: the package has no API', {
    deleted: ['packages/fs/etc/fs.api.md'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} ${ask}`,
    },
  ]);
});

test('a commit that changes the API report with the trailer Consumers: none passes, as the author says no repo uses the change', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([acme, globex]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: none',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'pass',
      message:
        'the trailer says no repo must change. No repo on this machine uses it.',
    },
  ]);
});

test('a commit that changes the API report and names an item of each consumer passes', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([acme, globex]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: #8123, #8124',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'pass',
      message:
        'each item of the Consumers trailer is in another repo. No repo on this machine uses it.',
    },
  ]);
});

test('the hook names the repos that use the changed package, and those that are not on the machine', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog(
    [acme],
    [
      { name: 'probe', gitCommonDirectory: repo.gitCommonDirectory },
      await consumer(
        top.path,
        'acme',
        '{ "dependencies": { "@probe/fs": "^1.0.0" } }',
      ),
      await consumer(
        top.path,
        'globex',
        '{ "dependencies": { "@probe/f": "^1.0.0" } }',
      ),
      { name: 'initech', gitCommonDirectory: join(top.path, 'initech/.git') },
    ],
  );
  const usage = 'Used by: acme. Not on this machine: initech.';

  // Act
  const without = await repo.commit('feat(fs): files can be moved', {
    changed: ['packages/fs/etc/fs.api.md'],
  });
  const none = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: none',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(without, [
    { kind: 'fail', message: `${asked} ${usage} ${instruction}` },
  ]);
  assert.deepEqual(none, [
    {
      kind: 'pass',
      message: `the trailer says no repo must change. ${usage}`,
    },
  ]);
});

test('a trailer that names an id agent-backlog does not have is refused, and the hook names the entry', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([acme, globex]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: #8123, #9999',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} The trailer names #9999, which agent-backlog does not have. ${ask}`,
    },
  ]);
});

test('a trailer that names an item of the repo of the commit is refused, as a consumer is another repo', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([
    acme,
    {
      id: 8368,
      gitCommonDirectory: repo.gitCommonDirectory,
    },
  ]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: #8123, #8368',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} The trailer names #8368, whose item is in this repo, not in a repo that uses the package. ${ask}`,
    },
  ]);
});

test('a trailer entry that is not #<id> is refused', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([acme, globex]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: #8123, acme#8124',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} The trailer names "acme#8124", which is not #<id>. ${ask}`,
    },
  ]);
});

test('with no agent-backlog on the PATH, a commit that changes the API report and names items in the form #<id> passes, and the hook says the items are not checked', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: #8123, #8124',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'pass',
      message:
        'the Consumers trailer names #8123, #8124; no agent-backlog is on the PATH, so its items are not checked',
    },
  ]);
});

test('with no agent-backlog on the PATH, a trailer entry that is not #<id> is still refused', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: #8123, acme#8124',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} The trailer names "acme#8124", which is not #<id>. ${instruction}`,
    },
  ]);
});

test('a snapshot whose folder is gone before agent-backlog starts is an error that names the folder, and does not pass as a machine with no agent-backlog', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([acme, globex]);
  const report = 'packages/fs/etc/fs.api.md';
  await appendFile(join(repo.root, report), '\n');
  const staged = await hookedGit(['add', report], {
    cwd: repo.root,
    env: isolatedEnvironment(top.path),
  });
  assert.equal(staged.code, 0, staged.stderr);
  const file = join(top.path, 'message');
  await writeFile(
    file,
    'feat(fs): files can be moved\n\nConsumers: #8123, #8124\n',
  );
  // nx reads the snapshot with packages first; the folder goes when the step
  // then asks for the snapshot where it runs agent-backlog.
  let folder: string | undefined;
  class FolderGone extends ConsumerItems {
    override async run({ message, commit }: CommitMsg) {
      const packaged = await commit.snapshot({ packages: true });
      const plain = await commit.snapshot();
      folder = plain.folder;
      Object.assign(commit, {
        snapshot: async (options?: { readonly packages?: boolean }) => {
          if (options?.packages === true) return packaged;
          await rm(plain.folder, { recursive: true });
          return plain;
        },
      });
      return super.run({ message, commit });
    }
  }

  // Act
  const outcomes = commitMsg(
    {
      root: repo.root,
      environment: {
        ...isolatedEnvironment(top.path),
        PATH: `${join(top.path, 'bin')}:/usr/bin:/bin`,
      },
      file,
    },
    [new FolderGone()],
  );

  // Assert
  await assert.rejects(outcomes, (error) => {
    assert.ok(error instanceof WorkingDirectoryError);
    assert.equal(error.cwd, folder);
    return true;
  });
});

test('a commit that changes no API report passes with no trailer', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);

  // Act
  const outcomes = await repo.commit('feat(fs): files can be moved', {
    changed: ['packages/fs/src/index.ts'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    { kind: 'pass', message: 'no API report changes' },
  ]);
});

test('a commit that changes the API report of a private package passes with no trailer, as no release publishes it', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);

  // Act
  const outcomes = await repo.commit('feat(tools): a new tool', {
    changed: ['packages/tools/etc/tools.api.md'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'pass',
      message: 'no API report of a published package changes',
    },
  ]);
});

test('a merge that takes the API report as a merged commit has it passes with no trailer', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.startMerge({
    theirs: { changed: ['packages/fs/etc/fs.api.md'] },
    ours: { changed: ['packages/fs/src/index.ts'] },
  });

  // Act
  const outcomes = await repo.commit("Merge branch 'side'", {});

  // Assert
  assert.deepEqual(outcomes, [
    { kind: 'pass', message: 'no API report changes' },
  ]);
});

test('a merge of two branches that takes the API report as the second merged commit has it passes with no trailer', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  const git = async (...args: string[]) => {
    const run = await hookedGit(args, {
      cwd: repo.root,
      env: isolatedEnvironment(top.path),
    });
    assert.equal(run.code, 0, run.stderr);
  };
  await git('branch', 'base');
  for (const [branch, path] of [
    ['first', 'packages/tools/src/index.ts'],
    ['second', 'packages/fs/etc/fs.api.md'],
    ['ours', 'packages/fs/src/index.ts'],
  ] as const) {
    await git('switch', '--quiet', '--create', branch, 'base');
    await appendFile(join(repo.root, path), '\n');
    await git('commit', '--quiet', '--no-verify', '--all', '-m', branch);
  }
  await git('merge', '--quiet', '--no-commit', 'first', 'second');

  // Act
  const outcomes = await repo.commit("Merge branches 'first' and 'second'", {});

  // Assert
  assert.deepEqual(outcomes, [
    { kind: 'pass', message: 'no API report changes' },
  ]);
});

test('a merge whose API report differs from that of every parent and has no Consumers trailer is stopped, and the hook names only that report', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.startMerge({
    theirs: {
      changed: ['packages/fs/etc/fs.api.md', 'packages/fs/etc/fs.watch.api.md'],
    },
    ours: { changed: ['packages/fs/src/index.ts'] },
  });

  // Act
  const outcomes = await repo.commit("Merge branch 'side'", {
    changed: ['packages/fs/etc/fs.api.md'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} ${instruction}`,
    },
  ]);
});
