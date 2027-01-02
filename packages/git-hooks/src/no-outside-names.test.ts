import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import {
  NoOutsideNames,
  type NoOutsideNamesOptions,
} from './no-outside-names.ts';
import { commitMsg } from './testing.ts';
import { hookedGit, isolatedEnvironment } from './testing/hooked-repository.ts';

const clean = [{ kind: 'pass', message: 'no new name of an outside repo' }];

// A repo in `<top>/probe` with `files` in its base commit, and an
// agent-backlog that knows the repo itself and these repos: acme-shop,
// rowstore, qrst, window (an ordinary word) and june (a month). The PATH of
// the hook is `<top>/bin`, with a link to node and to git, then /usr/bin and
// /bin, so no agent-backlog of the machine is on it.
async function repository(
  top: string,
  {
    files = {},
    backlog = true,
    ...options
  }: NoOutsideNamesOptions & {
    readonly files?: Readonly<Record<string, string>>;
    readonly backlog?: boolean;
  } = {},
) {
  const root = join(top, 'probe');
  const bin = join(top, 'bin');
  await mkdir(root);
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  const found = await new Command('sh', ['-c', 'command -v git'], {
    env: isolatedEnvironment(top),
    clock: globalThis,
  }).run();
  assert.equal(found.exitCode, 0, found.stderr);
  await symlink(found.stdout.trim(), join(bin, 'git'));
  const environment = {
    ...isolatedEnvironment(top),
    PATH: `${bin}:/usr/bin:/bin`,
  };
  const git = async (...args: string[]) => {
    const run = await hookedGit(args, { cwd: root, env: environment });
    assert.equal(run.code, 0, run.stderr);
  };
  const write = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  await git('init', '--quiet', '--initial-branch=main');
  await write('.gitignore', 'node_modules\n');
  for (const [path, content] of Object.entries(files))
    await write(path, content);
  await git('add', '--all');
  await git('commit', '--quiet', '-m', 'base');
  if (backlog) {
    const repositories = [
      { name: 'probe', gitCommonDirectory: await realpath(join(root, '.git')) },
      ...['acme-shop', 'rowstore', 'qrst', 'window', 'june'].map((name) => ({
        name,
        gitCommonDirectory: `/work/Projects/${name}/.git`,
      })),
    ];
    await writeFile(
      join(bin, 'agent-backlog'),
      `#!/usr/bin/env node
if (process.argv.slice(2).join(' ') !== 'repos list --json') {
  process.stderr.write('unexpected arguments: ' + process.argv.slice(2).join(' '));
  process.exit(2);
}
process.stdout.write(${JSON.stringify(JSON.stringify({ repositories, pagination: { next: null } }))});
`,
    );
    await chmod(join(bin, 'agent-backlog'), 0o755);
  }
  return {
    root,
    git,
    write,
    // Stages each change of the working tree and runs the step on the staged
    // commit with the message, as the commit-msg hook runs it.
    async commit(message: string) {
      await git('add', '--all');
      const file = join(top, 'message');
      await writeFile(file, `${message}\n`);
      return commitMsg({ root, environment, file }, [
        new NoOutsideNames(options),
      ]);
    },
  };
}

function stopped(...places: string[]) {
  return [
    {
      kind: 'fail',
      message: [
        'This commit names repos that this repo does not depend on:',
        ...places.map((place) => `  ${place}`),
        'Describe the lesson without the project, such as "an app with a large table". Write a backlog item as its bare #id, which is unique across repos.',
        'Add a repo to `uses` of NoOutsideNames only when this repo really uses it, and never a private repo in the file of a public one.',
      ].join('\n'),
    },
  ];
}

test('a commit that adds the name of an outside repo to a file or a path is stopped, and the hook names each place', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path, {
    files: { 'a.md': 'one\n-- x\ntwo\n' },
  });
  await repo.write(
    'a.md',
    'one\n++ y\nas in acme-shop.\ntwo\nAcme-shop/src/a.ts\n',
  );
  await repo.write('docs/acme-shop.md', 'a page\n');

  // Act
  const outcomes = await repo.commit('docs: a page');

  // Assert
  assert.deepEqual(
    outcomes,
    stopped(
      'acme-shop  path docs/acme-shop.md',
      'acme-shop  a.md:3',
      'acme-shop  a.md:5',
    ),
  );
});

test('the hook shows at most ten places of a name, then the number left', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path);
  await repo.write('a.md', 'acme-shop\n'.repeat(12));

  // Act
  const outcomes = await repo.commit('docs: a page');

  // Assert
  assert.deepEqual(
    outcomes,
    stopped(
      ...Array.from(
        { length: 10 },
        (_, index) => `acme-shop  a.md:${String(index + 1)}`,
      ),
      'acme-shop  and 2 more',
    ),
  );
});

test('a message that names an outside repo in its body or in a trailer is stopped', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path);

  // Act
  const inBody = await repo.commit(
    'fix: a row is read once\n\nSeen in acme-shop.\n\nConsumers: #12',
  );
  const inTrailer = await repo.commit(
    'fix: a row is read once\n\nConsumers: acme-shop#12',
  );

  // Assert
  assert.deepEqual(inBody, stopped('acme-shop  message: Seen in acme-shop.'));
  assert.deepEqual(
    inTrailer,
    stopped('acme-shop  message: Consumers: acme-shop#12'),
  );
});

test('a commit that edits a line with an old name, or moves a file that has one, passes', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path, {
    files: {
      'a.md': 'as in acme-shop\n',
      'docs/rowstore.md': 'the page of rowstore\n',
    },
  });
  await repo.write('a.md', 'a new line\n\n  as acme-shop does\n');
  await mkdir(join(repo.root, 'notes'));
  await rename(
    join(repo.root, 'docs/rowstore.md'),
    join(repo.root, 'notes/rowstore.md'),
  );

  // Act
  const outcomes = await repo.commit('docs: a page moves');

  // Assert
  assert.deepEqual(outcomes, clean);
});

test('the repo itself, its own package, a repo of `uses`, agent-backlog and the repo behind a dependency may be named', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path, {
    uses: ['rowstore'],
    files: {
      'packages/a/package.json':
        '{ "name": "@probe/qrst", "devDependencies": { "@acme/cart": "^1.0.0", "absent": "^1.0.0" } }\n',
    },
  });
  await repo.write(
    'node_modules/@acme/cart/package.json',
    '{ "repository": { "url": "git+https://github.com/acme/acme-shop.git" } }\n',
  );
  await repo.write(
    'a.md',
    'probe, qrst, rowstore, agent-backlog and acme-shop\n',
  );

  // Act
  const outcomes = await repo.commit('docs: a page');

  // Assert
  assert.deepEqual(outcomes, clean);
});

test('the commit that removes a dependency may name it', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path, {
    files: {
      'package.json': '{ "dependencies": { "@rowstore/client": "^1.0.0" } }\n',
    },
  });
  await repo.write('package.json', '{ "dependencies": {} }\n');

  // Act
  const outcomes = await repo.commit('refactor: rowstore is gone');

  // Assert
  assert.deepEqual(outcomes, clean);
});

test('a word, a month, another case, a longer hyphenated name, a package of a scope and a file are not the name of a repo', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path);
  await repo.write(
    'a.md',
    'a window in June\nRowStore and QRST\nmy-rowstore-copy and acme-shop2\n@other/rowstore and ./sql/rowstore.ts\n',
  );

  // Act
  const outcomes = await repo.commit('feat: a window');

  // Assert
  assert.deepEqual(outcomes, clean);
});

test('an ordinary word with an item id or after its parent folder is the name of a repo', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path);
  await repo.write('a.md', 'window#12\n~/Projects/june/src\nmyProjects/june\n');

  // Act
  const outcomes = await repo.commit('docs: a window');

  // Assert
  assert.deepEqual(outcomes, stopped('window  a.md:1', 'june  a.md:2'));
});

test('a merge passes with the names that a merged commit brings, and is stopped for its own message', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path);
  await repo.git('switch', '--quiet', '--create', 'side');
  await repo.write('a.md', 'as in acme-shop\n');
  await repo.git('add', '--all');
  await repo.git('commit', '--quiet', '-m', 'theirs');
  await repo.git('switch', '--quiet', 'main');
  await repo.git('merge', '--quiet', '--no-commit', '--no-ff', 'side');

  // Act
  const plain = await repo.commit("Merge branch 'side'");
  const named = await repo.commit("Merge branch 'side' for acme-shop");

  // Assert
  assert.deepEqual(plain, clean);
  assert.deepEqual(
    named,
    stopped("acme-shop  message: Merge branch 'side' for acme-shop"),
  );
});

test('with no agent-backlog on the PATH a commit passes, and the hook says the names are not checked', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(top.path, { backlog: false });
  await repo.write('a.md', 'as in acme-shop\n');

  // Act
  const outcomes = await repo.commit('docs: a page');

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'pass',
      message:
        'no agent-backlog is on the PATH, so the names of outside repos are not checked',
    },
  ]);
});
