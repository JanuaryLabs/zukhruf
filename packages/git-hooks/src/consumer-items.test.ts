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

interface Item {
  readonly id: number;
  readonly repositoryName: string;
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
    // Puts in `<top>/bin` an agent-backlog that has the items, and answers
    // `items list --item <ids> --json` as agent-backlog does: the items of the
    // ids that it has, in any repo, in a list document.
    async backlog(items: readonly Item[]) {
      await writeFile(join(top, 'bin/items.json'), JSON.stringify(items));
      await writeFile(
        join(top, 'bin/agent-backlog'),
        `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const [group, command, flag, ids, json] = process.argv.slice(2);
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

const meddit = {
  id: 8123,
  repositoryName: 'meddit',
  gitCommonDirectory: '/work/meddit/.git',
};
const elt = {
  id: 8124,
  repositoryName: 'elt',
  gitCommonDirectory: '/work/elt/.git',
};

const asked =
  'this commit changes the public API of @probe/fs (packages/fs/etc/fs.api.md).';
const ask =
  'File an item in each repo that uses it and name them in a trailer: Consumers: meddit#8123, elt#8124. A package that no repo uses yet, or a change that no consumer reads (a new export), needs no item: say so in the trailer: Consumers: none';

test('a commit that changes the API report of a published package and has no Consumers trailer is stopped, and the hook names the package and its report', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([meddit, elt]);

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
  await repo.backlog([meddit, elt]);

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
  await repo.backlog([meddit, elt]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: none',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    { kind: 'pass', message: 'the trailer says no repo uses the change' },
  ]);
});

test('a commit that changes the API report and names an item of each consumer in its repo passes', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([meddit, elt]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: meddit#8123, elt#8124',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'pass',
      message:
        'each item of the Consumers trailer is in the repo that it names',
    },
  ]);
});

test('a trailer that names an id agent-backlog does not have is refused, and the hook names the entry', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([meddit, elt]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: meddit#8123, elt#9999',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} The trailer names elt#9999, which agent-backlog does not have. ${ask}`,
    },
  ]);
});

test('a trailer that names an item of the repo of the commit is refused, as a consumer is another repo', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([
    meddit,
    {
      id: 8368,
      repositoryName: 'probe',
      gitCommonDirectory: repo.gitCommonDirectory,
    },
  ]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: meddit#8123, probe#8368',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} The trailer names probe#8368, whose item is in this repo, not in a repo that uses the package. ${ask}`,
    },
  ]);
});

test('a trailer whose repo name is not the repo of the item is refused, and the hook names the repo of the item', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([meddit, elt]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: meddit#8124',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} The trailer names meddit#8124, whose item is in elt, not in meddit. ${ask}`,
    },
  ]);
});

test('a trailer entry that is not <repo>#<id> is refused', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([meddit, elt]);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: meddit#8123, elt 8124',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} The trailer names "elt 8124", which is not <repo>#<id>. ${ask}`,
    },
  ]);
});

test('with no agent-backlog on the PATH, a commit that changes the API report and names items in the form <repo>#<id> passes, and the hook says the items are not checked', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: meddit#8123, elt#8124',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'pass',
      message:
        'the Consumers trailer names meddit#8123, elt#8124; no agent-backlog is on the PATH, so its items are not checked',
    },
  ]);
});

test('with no agent-backlog on the PATH, a trailer entry that is not <repo>#<id> is still refused', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);

  // Act
  const outcomes = await repo.commit(
    'feat(fs): files can be moved\n\nConsumers: meddit#8123, elt 8124',
    { changed: ['packages/fs/etc/fs.api.md'] },
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message: `${asked} The trailer names "elt 8124", which is not <repo>#<id>. ${ask}`,
    },
  ]);
});

test('a snapshot whose folder is gone before agent-backlog starts is an error that names the folder, and does not pass as a machine with no agent-backlog', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.backlog([meddit, elt]);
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
    'feat(fs): files can be moved\n\nConsumers: meddit#8123, elt#8124\n',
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
      message: `${asked} ${ask}`,
    },
  ]);
});
