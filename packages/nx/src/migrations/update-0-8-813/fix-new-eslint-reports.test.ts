import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { type Tree, readJson } from '@nx/devkit';
import { FsTree } from 'nx/src/generators/tree';

import { type TemporaryDirectory, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import { linkPackages } from '../../testing/link-packages.ts';
import fixNewEslintReports from './fix-new-eslint-reports.ts';

const prefix = 'fix-new-eslint-reports:';

const path = 'apps/sync/src/main.ts';

const leftListener =
  'only aborts at a termination signal, so the process then ends with exit code 0, and it stays; give the work the signal of a Shutdown of @zukhruf/shutdown by hand, in a `const` when the work goes on after the end of the scope.';
const leftMain =
  'starts main() and does not await it, in a shape that stays; await main() at the top level by hand.';
const leftRegion =
  'has a region marker that shares its comment or its line of JSX with other text; delete the marker by hand.';
const leftException =
  'has an HTTPException with no cause; add by hand a cause with a code that the client can read.';
const readsError = (error: string, member: string) =>
  `reads ${error}.${member} in its new catch block, where ${error} is unknown; check it first, with Error.isError(${error}), by hand.`;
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
      steps: [],
    },
    {
      title: 'main().catch(console.error) becomes a try and a catch',
      before: `const main = async () => {};
void main().catch(console.error);
`,
      after: `const main = async () => {};
try {
  await main();
} catch (error) {
  console.error(error);
}
`,
      steps: [],
    },
    {
      title:
        'a new catch block that reads a member of the error is a next step',
      before: `async function main() {}

main().catch((reason) => { console.error(reason.message, reason.stack); });
`,
      after: `async function main() {}

try {
  await main();
} catch (reason) {
  console.error(reason.message, reason.stack);
}
`,
      steps: [`6 ${readsError('reason', 'message')}`],
    },
    {
      title: 'a new catch block that checks the error first gives no next step',
      before: `async function main() {}
main().catch((error) => {
  if (Error.isError(error)) console.error(error.message);
  else console.error(error instanceof Response ? error.status : error);
});
`,
      after: `async function main() {}
try {
  await main();
} catch (error) {
  if (Error.isError(error)) console.error(error.message);
  else console.error(error instanceof Response ? error.status : error);
}
`,
      steps: [],
    },
    {
      title: 'a chain that ends in .finally stays',
      before: `async function main() {}
main()
  .catch(console.error)
  .finally(() => console.log('done'));
`,
      after: undefined,
      steps: [`2 ${leftMain}`],
    },
    {
      title: 'each region marker goes, and the code around it stays',
      before: `// #region Read
export const read = 1;
// #endregion

//#region Write
export const write = 2; // #endregion
`,
      after: `export const read = 1;

export const write = 2;
`,
      steps: [],
    },
    {
      title: 'a region marker in a comment that says more stays',
      before: `/* #region Read
 * Reads the first page only.
 */
export const read = 1;
`,
      after: undefined,
      steps: [`1 ${leftRegion}`],
    },
    {
      title: 'a line that a disable comment of the repo covers stays',
      before: `// eslint-disable-next-line zukhruf/no-region-comment -- read by a tool
// #region Read
export const read = 1; // eslint-disable-line acme/unknown
`,
      after: undefined,
      steps: [],
    },
    {
      title: 'a rule of ESLint that a comment turns on fixes nothing',
      before: `/* eslint prefer-const: "error" */
// #region Read
let read = 1;
console.log(read);
`,
      after: `/* eslint prefer-const: "error" */
let read = 1;
console.log(read);
`,
      steps: [],
    },
    {
      title:
        'an HTTPException with no cause is a next step at its line after the other changes',
      before: `// #region Errors
import { HTTPException } from 'hono/http-exception';
// #endregion

export const missing = () => new HTTPException(404);
export const known = () => new HTTPException(404, { cause: { code: 'a' } });
export const refused = () => new HTTPException(403, { message: 'No' });
`,
      after: `import { HTTPException } from 'hono/http-exception';

export const missing = () => new HTTPException(404);
export const known = () => new HTTPException(404, { cause: { code: 'a' } });
export const refused = () => new HTTPException(403, { message: 'No' });
`,
      steps: [`3 ${leftException}`, `5 ${leftException}`],
    },
    {
      title: 'a file that does not parse is named, and not taken as clean',
      before: `// #region Read
export const read = ;
`,
      after: undefined,
      steps: [`2 was not checked: Parsing error: Expression expected.`],
    },
  ],
  ({ title, before, after, steps }) =>
    test(`${title}, and a second run changes nothing`, async () => {
      await using folder = await repo({ [path]: before });
      const tree = new FsTree(folder.path, false);

      const { nextSteps } = await fixNewEslintReports(tree);

      assert.deepEqual(
        [...changes(tree)],
        after === undefined ? [] : [[path, after]],
      );
      assert.deepEqual(
        nextSteps,
        steps.map((step) => `${prefix} ${path}:${step}`),
      );

      await flush(folder.path, tree);
      const again = new FsTree(folder.path, false);
      await fixNewEslintReports(again);

      assert.deepEqual([...changes(again)], []);
    }),
);

test('a region marker in JSX goes with its braces', async () => {
  const page = 'apps/web/src/page.tsx';
  await using folder = await repo({
    [page]: `export const Page = () => (
  <main>
    {/* #region Header */}
    <h1>Orders</h1>
    {/* #endregion */}
  </main>
);
`,
  });
  const tree = new FsTree(folder.path, false);

  const { nextSteps } = await fixNewEslintReports(tree);

  assert.equal(
    tree.read(page, 'utf8'),
    `export const Page = () => (
  <main>
    <h1>Orders</h1>
  </main>
);
`,
  );
  assert.deepEqual(nextSteps, []);
});

test('an HTTPException with no cause in a test file gives no next step, because the preset leaves out test files', async () => {
  await using folder = await repo({
    'apps/sync/src/main.test.ts': `import { HTTPException } from 'hono/http-exception';

export const missing = () => new HTTPException(404);
`,
  });
  const tree = new FsTree(folder.path, false);

  const { nextSteps } = await fixNewEslintReports(tree);

  assert.deepEqual([...changes(tree)], []);
  assert.deepEqual(nextSteps, []);
});

test('a JavaScript file gets the fixes of the rules, and a listener in it is a next step', async () => {
  const script = 'tools/sync.js';
  await using folder = await repo({
    [script]: `const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
async function main() {
  await fetch('https://acme.test', { signal: stopping.signal });
}
main();
`,
  });
  const tree = new FsTree(folder.path, false);

  const { nextSteps } = await fixNewEslintReports(tree);

  assert.equal(
    tree.read(script, 'utf8'),
    `const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
async function main() {
  await fetch('https://acme.test', { signal: stopping.signal });
}
await main();
`,
  );
  assert.deepEqual(nextSteps, [`${prefix} ${script}:2 ${leftListener}`]);
});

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
      title:
        'a controller that main() reads, with the main() that the fixer awaits and an import of process that only the listener reads',
      before: `import process from 'node:process';
import { watch } from './watch.ts';

const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());

async function main() {
  while (!stopping.signal.aborted) await watch(stopping.signal);
}

main().catch(console.error);
`,
      after: `import { watch } from './watch.ts';
import { Shutdown } from '@zukhruf/shutdown';

const stopping = new Shutdown();

async function main() {
  while (!stopping.signal.aborted) await watch(stopping.signal);
}

try {
  await main();
} catch (error) {
  console.error(error);
}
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
    {
      title:
        'a controller whose signal goes to a server that the module does not await, with an import of process that the module still reads',
      before: `import process from 'node:process';
import { serve } from './server.ts';

const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
const server = serve({ port: process.env.PORT, signal: stopping.signal });
console.log(server.port);
`,
      after: `import process from 'node:process';
import { serve } from './server.ts';
import { Shutdown } from '@zukhruf/shutdown';

const stopping = new Shutdown();
const server = serve({ port: process.env.PORT, signal: stopping.signal });
console.log(server.port);
`,
    },
    {
      title: 'a controller whose signal goes to await listen()',
      before: `import { listen } from './server.ts';

const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
await listen({ signal: stopping.signal });
`,
      after: `import { listen } from './server.ts';
import { Shutdown } from '@zukhruf/shutdown';

const stopping = new Shutdown();
await listen({ signal: stopping.signal });
`,
    },
    {
      title:
        'a controller whose signal is read in functions of the file, one of them exported and one that a timer calls',
      before: `import { poll } from './poll.ts';

const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
export async function run() {
  await poll(stopping.signal);
}
setInterval(() => poll(stopping.signal), 1000);
`,
      after: `import { poll } from './poll.ts';
import { Shutdown } from '@zukhruf/shutdown';

const stopping = new Shutdown();
export async function run() {
  await poll(stopping.signal);
}
setInterval(() => poll(stopping.signal), 1000);
`,
    },
    {
      title:
        'the first controller of two, whose second stays with a next step,',
      before: `import { pull, push } from './work.ts';

const pulling = new AbortController();
const pushing = new AbortController();
process.once('SIGINT', () => pulling.abort());
process.once('SIGTERM', () => pushing.abort());
await pull(pulling.signal);
await push(pushing.signal);
`,
      after: `import { pull, push } from './work.ts';
import { Shutdown } from '@zukhruf/shutdown';

const pulling = new Shutdown();
const pushing = new AbortController();
process.once('SIGTERM', () => pushing.abort());
await pull(pulling.signal);
await push(pushing.signal);
`,
      left: [`${prefix} ${path}:6 ${leftListener}`],
    },
  ],
  ({ title, before, after, alias, left = [] }) =>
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
        ...left,
      ]);

      await flush(folder.path, tree);
      const again = new FsTree(folder.path, false);
      const { nextSteps: second } = await fixNewEslintReports(again);

      assert.deepEqual([...changes(again)], []);
      assert.deepEqual(second, left);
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

void test.each(
  [
    {
      title: 'a controller that the module aborts elsewhere too',
      code: `const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
await run(stopping.signal).catch(() => stopping.abort());
`,
      lines: [2],
    },
    {
      title: 'a controller that the module exports',
      code: `export const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());
await poll(stopping.signal);
`,
      lines: [2],
    },
    {
      title: 'a controller with a type that Shutdown does not have',
      code: `const stopping: AbortController = new AbortController();
process.once('SIGINT', () => stopping.abort());
await poll(stopping.signal);
`,
      lines: [2],
    },
    {
      title: 'a listener that gives a reason',
      code: `const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort('stopped'));
await poll(stopping.signal);
`,
      lines: [2],
    },
    {
      title: 'a listener with a comment, which would go with it',
      code: `const stopping = new AbortController();
process.once('SIGINT', () => {
  // The next run reads the rest.
  stopping.abort();
});
await poll(stopping.signal);
`,
      lines: [2],
    },
    {
      title: 'a listener with one for another event chained to it',
      code: `const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort()).on('message', () => stopping.abort());
await poll(stopping.signal);
`,
      lines: [2],
    },
    {
      title: 'one listener of two that a loop adds',
      code: `const stopping = new AbortController();
process.once('SIGHUP', () => stopping.abort());
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => stopping.abort());
}
await poll(stopping.signal);
`,
      lines: [2, 4],
    },
  ],
  ({ title, code, lines }) =>
    test(`${title} stays, and each listener is a next step`, async () => {
      await using folder = await repo({ [path]: code });
      const tree = new FsTree(folder.path, false);

      const { nextSteps } = await fixNewEslintReports(tree);

      assert.deepEqual([...changes(tree)], []);
      assert.deepEqual(
        nextSteps,
        lines.map((line) => `${prefix} ${path}:${line} ${leftListener}`),
      );
    }),
);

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

test('a root package.json whose @zukhruf/eslint names no version gives no range, and a next step says so', async () => {
  await using folder = await repo({
    'package.json': JSON.stringify({
      name: '@acme/source',
      type: 'module',
      devDependencies: { '@zukhruf/eslint': 'workspace:*' },
    }),
    [path]: listening,
  });
  const tree = new FsTree(folder.path, false);

  const { nextSteps } = await fixNewEslintReports(tree);

  assert.deepEqual([...changes(tree).keys()], [path]);
  assert.equal(
    nextSteps[0],
    `${prefix} apps/sync/package.json does not declare @zukhruf/shutdown, which its code imports; add it to dependencies at the version of @zukhruf/eslint by hand.`,
  );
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

test('a repo with no source file gets a next step, because nothing was checked', async () => {
  await using folder = await repo({});

  const { nextSteps } = await fixNewEslintReports(
    new FsTree(folder.path, false),
  );

  assert.deepEqual(nextSteps, [
    `${prefix} nothing was checked, because the repo has no source file that Git does not ignore.`,
  ]);
});

test('a repo that does not declare @zukhruf/eslint gets nothing', async () => {
  const tree = generatorTree();
  tree.write(path, '// #region Read\n');

  const { nextSteps } = await fixNewEslintReports(tree);

  assert.equal(tree.read(path, 'utf8'), '// #region Read\n');
  assert.deepEqual(nextSteps, []);
});

const older = {
  'node_modules/@zukhruf/eslint/package.json': JSON.stringify({
    name: '@zukhruf/eslint',
    type: 'module',
    exports: { '.': './index.js', './modern-node': './index.js' },
  }),
  'node_modules/@zukhruf/eslint/index.js': 'export default { rules: {} };\n',
};

void test.each(
  [
    { kind: 'has not installed @zukhruf/eslint', files: {} },
    { kind: 'has a version of it with no such rules', files: older },
  ],
  ({ kind, files }) =>
    test(`a repo that ${kind} gets one next step and no change`, async () => {
      await using folder = await repo(
        { ...files, [path]: '// #region Read\n' },
        ['eslint', 'typescript-eslint'],
      );
      const tree = new FsTree(folder.path, false);

      const { nextSteps } = await fixNewEslintReports(tree);

      assert.deepEqual([...changes(tree)], []);
      assert.equal(nextSteps.length, 1);
      assert.match(
        nextSteps[0] ?? '',
        /nothing was checked, because .* @zukhruf\/eslint \d+\.\d+\.\d+ or later/,
      );
    }),
);
