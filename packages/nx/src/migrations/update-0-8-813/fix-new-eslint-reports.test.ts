import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { type Tree, readJson } from '@nx/devkit';
import { FsTree } from 'nx/src/generators/tree';

import { type TemporaryDirectory, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { changes } from '../../testing/generator-tree.ts';
import { linkPackages } from '../../testing/link-packages.ts';
import fixNewEslintReports from './fix-new-eslint-reports.ts';

const prefix = 'fix-new-eslint-reports:';

const path = 'apps/sync/src/main.ts';

const leftListener =
  'only aborts at a termination signal, so the process then ends with exit code 0, and it stays; give the work the signal of a Shutdown of @zukhruf/shutdown by hand, in a `const` when the work goes on after the end of the scope.';
const getsShutdown = `${prefix} apps/sync/package.json gets @zukhruf/shutdown ^0.8.813 in dependencies, the range of @zukhruf/eslint in the root package.json; run npm install`;

/**
 * A repo on the disk that has installed ESLint, typescript-eslint and the
 * @zukhruf/eslint of this workspace: the migration loads them from there, and
 * the rules read each package.json from there.
 */
async function repo(
  files: Record<string, string>,
  installed = ['eslint', 'typescript-eslint', '@zukhruf/eslint'],
): Promise<TemporaryDirectory> {
  const folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files: {
      '.gitignore': 'node_modules\nignored\n',
      '.prettierrc': '{ "singleQuote": true }\n',
      'package.json': JSON.stringify({
        name: '@acme/source',
        type: 'module',
        devDependencies: { '@zukhruf/eslint': '^0.8.813' },
      }),
      'apps/sync/package.json': JSON.stringify({
        name: '@acme/sync',
        type: 'module',
      }),
      ...files,
    },
  });
  await linkPackages(folder.path, installed);
  return folder;
}

/** Writes the changes of the Tree to the disk, as Nx does after each migration. */
async function flush(root: string, tree: Tree): Promise<void> {
  for (const [file, content] of changes(tree)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content ?? '');
  }
}

void test.each(
  [
    {
      title: 'main().catch() with a block becomes a try and a catch',
      before: `async function main() {}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`,
      after: `async function main() {}
try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
`,
    },
    {
      title: 'a line that a disable comment of the repo covers stays',
      before: `// eslint-disable-next-line zukhruf/no-region-comment -- read by a tool
// #region Read
export const read = 1; // eslint-disable-line acme/unknown
`,
      after: undefined,
    },
  ],
  ({ title, before, after }) =>
    test(`${title}, and a second run changes nothing`, async () => {
      await using folder = await repo({ [path]: before });
      const tree = new FsTree(folder.path, false);

      const { nextSteps } = await fixNewEslintReports(tree);

      assert.deepEqual(
        [...changes(tree)],
        after === undefined ? [] : [[path, after]],
      );
      assert.deepEqual(nextSteps, []);

      await flush(folder.path, tree);
      const again = new FsTree(folder.path, false);
      await fixNewEslintReports(again);

      assert.deepEqual([...changes(again)], []);
    }),
);

void test.each(
  [
    {
      title: 'a controller whose signal goes to two awaited calls',
      before: `import { pull, push } from './work.ts';

// Ctrl-C stops the work.
const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());

await pull({ signal: stopping.signal });
await push(stopping.signal);
`,
      after: `import { pull, push } from './work.ts';
import { Shutdown } from '@zukhruf/shutdown';

// Ctrl-C stops the work.
const stopping = new Shutdown();

await pull({ signal: stopping.signal });
await push(stopping.signal);
`,
    },
    {
      title: 'a controller with a listener for SIGINT and one for SIGTERM',
      before: `#!/usr/bin/env node
const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
process.on('SIGTERM', () => {
  stopping.abort();
});
for await (const page of pages(stopping.signal)) console.log(page);
`,
      after: `#!/usr/bin/env node
import { Shutdown } from '@zukhruf/shutdown';
const stopping = new Shutdown();
for await (const page of pages(stopping.signal)) console.log(page);
`,
    },
    {
      title: 'a controller in a file that has the name Shutdown already',
      before: `import { Shutdown, run } from './server.ts';

const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
await run(Shutdown, { stopping: stopping.signal });
`,
      after: `import { Shutdown, run } from './server.ts';
import { Shutdown as ZukhrufShutdown } from '@zukhruf/shutdown';

const stopping = new ZukhrufShutdown();
await run(Shutdown, { stopping: stopping.signal });
`,
      alias: `${prefix} ${path} imports Shutdown of '@zukhruf/shutdown' as ZukhrufShutdown, since the file names Shutdown already`,
    },
  ],
  ({ title, before, after, alias }) =>
    test(`${title} becomes a Shutdown, and a second run changes nothing`, async () => {
      await using folder = await repo({ [path]: before });
      const tree = new FsTree(folder.path, false);

      const { nextSteps } = await fixNewEslintReports(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(readJson(tree, 'apps/sync/package.json'), {
        name: '@acme/sync',
        type: 'module',
        dependencies: { '@zukhruf/shutdown': '^0.8.813' },
      });
      assert.deepEqual(nextSteps, [
        ...(alias === undefined ? [] : [alias]),
        getsShutdown,
      ]);

      await flush(folder.path, tree);
      const again = new FsTree(folder.path, false);
      const { nextSteps: second } = await fixNewEslintReports(again);

      assert.deepEqual([...changes(again)], []);
      assert.deepEqual(second, []);
    }),
);

test('a migrated server runs on after its module ends, and dies by SIGINT', async (t) => {
  await using folder = await repo(
    {
      [path]: `import { once } from 'node:events';
import { createServer } from 'node:http';

const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());

const server = createServer((_request, response) => response.end('alive'));
server.listen({ host: '127.0.0.1', port: 0, signal: stopping.signal });
await once(server, 'listening');
console.log('port', String(server.address().port));
`,
    },
    ['eslint', 'typescript-eslint', '@zukhruf/eslint', '@zukhruf/shutdown'],
  );
  const tree = new FsTree(folder.path, false);
  await fixNewEslintReports(tree);
  await flush(folder.path, tree);
  // The condition reads the source of the linked @zukhruf/shutdown, which the
  // build of this package does not build.
  await using program = await new Command(
    process.execPath,
    ['--conditions=@zukhruf/source', join(folder.path, path)],
    { env: process.env, clock: globalThis },
  ).start({ ready: { line: /^port \d+$/ }, signal: t.signal });

  // The line is the last statement of the module, so an answer comes after its end.
  const answer = await fetch(
    `http://127.0.0.1:${program.readyLine.slice('port '.length)}`,
  );
  const body = await answer.text();
  program.signal('SIGINT');

  assert.equal(body, 'alive');
  assert.deepEqual(await program.ended, { signal: 'SIGINT' });
});

test('a controller that the module aborts elsewhere too stays, and each listener is a next step', async () => {
  const code = `const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
await run(stopping.signal).catch(() => stopping.abort());
`;
  const lines = [2];
  await using folder = await repo({ [path]: code });
  const tree = new FsTree(folder.path, false);

  const { nextSteps } = await fixNewEslintReports(tree);

  assert.deepEqual([...changes(tree)], []);
  assert.deepEqual(
    nextSteps,
    lines.map((line) => `${prefix} ${path}:${line} ${leftListener}`),
  );
});

const listening = `const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
await poll(stopping.signal);
`;

test('the project of a file under a package.json with no name is the one above it', async () => {
  await using folder = await repo({
    'apps/sync/scripts/package.json': '{ "type": "module" }',
    'apps/sync/scripts/sync.ts': listening,
  });
  const tree = new FsTree(folder.path, false);

  const { nextSteps } = await fixNewEslintReports(tree);

  assert.equal(nextSteps[0], getsShutdown);
  assert.equal(
    tree.read('apps/sync/scripts/package.json', 'utf8'),
    '{ "type": "module" }',
  );
});

test('a package.json that declares @zukhruf/shutdown keeps its range', async () => {
  const manifest = JSON.stringify({
    name: '@acme/sync',
    type: 'module',
    dependencies: { '@zukhruf/shutdown': '0.8.700' },
  });
  await using folder = await repo({
    'apps/sync/package.json': manifest,
    [path]: listening,
  });
  const tree = new FsTree(folder.path, false);

  await fixNewEslintReports(tree);

  assert.equal(tree.read('apps/sync/package.json', 'utf8'), manifest);
});

test('code that a tool wrote and what Git ignores stay, and give no next step', async () => {
  const marker = '// #region Read\nexport const read = 1;\n';
  await using folder = await repo({
    'apps/sync/dist/main.js': marker,
    'apps/sync/node_modules/acme/index.js': marker,
    'apps/sync/src/generated/client.ts': marker,
    'apps/sync/src/client.ts': `/* eslint-disable */\n/* Auto-generated: do not edit. */\n${marker}`,
    'apps/sync/src/env.d.ts': marker,
    'ignored/main.ts': marker,
    [path]: 'export const main = 1;\n',
  });
  const tree = new FsTree(folder.path, false);

  const { nextSteps } = await fixNewEslintReports(tree);

  assert.deepEqual([...changes(tree)], []);
  assert.deepEqual(nextSteps, []);
});

test('a repo that has not installed @zukhruf/eslint gets one next step and no change', async () => {
  await using folder = await repo({ ...{}, [path]: '// #region Read\n' }, [
    'eslint',
    'typescript-eslint',
  ]);
  const tree = new FsTree(folder.path, false);

  const { nextSteps } = await fixNewEslintReports(tree);

  assert.deepEqual([...changes(tree)], []);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /nothing was checked, because .* @zukhruf\/eslint \d+\.\d+\.\d+ or later/,
  );
});
