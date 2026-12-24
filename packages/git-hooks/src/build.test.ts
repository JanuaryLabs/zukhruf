import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import { repository } from './testing/pre-push-repository.ts';
import { toolPackages } from './testing/tool-packages.ts';

// `git push` with more environment variables for the hook.
function gitPush(
  repo: { readonly root: string; readonly environment: NodeJS.ProcessEnv },
  extra: Record<string, string>,
  ...args: string[]
) {
  return new Command('git', ['-c', 'core.hooksPath=.husky', 'push', ...args], {
    env: { ...repo.environment, ...extra },
    clock: globalThis,
    cwd: repo.root,
  });
}

// Runs `git push` with more environment variables for the hook, to its end.
async function push(
  repo: { readonly root: string; readonly environment: NodeJS.ProcessEnv },
  extra: Record<string, string>,
  ...args: string[]
) {
  const run = await gitPush(repo, extra, ...args).run();
  if (run.exitCode === undefined) throw new ExitError('git push', run);
  return { code: run.exitCode, stderr: run.stderr };
}

// An Nx workspace of npm, installed the way npm installs it: a real
// node_modules with the workspace links, nx (linked from zukhruf's install,
// since no test may install from the registry), and npm's hidden lockfile.
// The committed package-lock.json matches the install.
//
// Project a is a library with no build. b's build imports @probe/a through
// node_modules, and c's build reads only its own file. A build fails with 30
// error lines when the file that it reads holds BROKEN, and also when it does
// not run with the production configuration. c's lint passes only with
// PROBE_ENV=yes. With PROBE_RECORD, a build writes its folder there. With
// PROBE_NODE_ENV, a build writes its NODE_ENV there, or `unset`. With
// PROBE_FOLDERS, a build adds a line to that file: its folder, a tab, and the
// earlier folders of the file that still exist, out of other snapshots. With
// PROBE_GATE, b's build waits for a write to the file `<gate>.release`, and then
// writes `<gate>.done`. With PROBE_AFTER, b's build writes `<gate>.second`, and fails
// unless `<gate>.done` is there: it ran while the gated build had not ended.
async function workspace(folder: string, hook: string) {
  const repo = await repository(folder, hook);
  await repo.write('.gitignore', 'node_modules\n.nx\n');
  await repo.write(
    'package.json',
    '{ "name": "probe", "private": true, "type": "module", "workspaces": ["packages/*"] }\n',
  );
  await repo.write('nx.json', '{}\n');
  await repo.write(
    'tools/build.mjs',
    `import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const [project, configuration] = process.argv.slice(2);
if (configuration !== 'production') {
  console.error('not the production configuration');
  process.exit(5);
}
if (process.env.PROBE_RECORD) writeFileSync(process.env.PROBE_RECORD, process.cwd());
if (process.env.PROBE_NODE_ENV) writeFileSync(process.env.PROBE_NODE_ENV, process.env.NODE_ENV ?? 'unset');
const folders = process.env.PROBE_FOLDERS;
if (folders) {
  const snapshotOf = (path) => path.slice(0, path.indexOf('/tree'));
  const earlier = existsSync(folders)
    ? readFileSync(folders, 'utf8').split('\\n').filter(Boolean).map((line) => line.split('\\t')[0])
    : [];
  const alive = earlier.filter(
    (path) => snapshotOf(path) !== snapshotOf(process.cwd()) && existsSync(path),
  );
  appendFileSync(folders, \`\${process.cwd()}\\t\${alive.join(',')}\\n\`);
}
const gate = process.env.PROBE_GATE;
if (gate && project === 'b') {
  // The watch starts before \`.started\` tells the test to write, so the write cannot be missed.
  writeFileSync(\`\${gate}.release\`, '');
  const release = watch(\`\${gate}.release\`);
  writeFileSync(\`\${gate}.started\`, '');
  await once(release, 'change');
  release.close();
  writeFileSync(\`\${gate}.done\`, '');
}
const after = process.env.PROBE_AFTER;
if (after && project === 'b') writeFileSync(\`\${after}.second\`, '');
if (after && project === 'b' && !existsSync(\`\${after}.done\`)) {
  console.error('ran while the other build had not ended');
  process.exit(6);
}
const read = project === 'b'
  ? createRequire(\`\${process.cwd()}/packages/b/package.json\`).resolve('@probe/a')
  : \`packages/\${project}/index.js\`;
if (readFileSync(read, 'utf8').includes('BROKEN')) {
  for (let line = 0; line < 30; line++) console.error(\`error \${line} in \${project}\`);
  process.exit(2);
}
console.log(\`built \${project}\`);
`,
  );
  await repo.write(
    'tools/lint.mjs',
    `if (process.env.PROBE_ENV !== 'yes') {
  console.error('PROBE_ENV did not reach the task');
  process.exit(4);
}
`,
  );
  const build = (project: string) => ({
    executor: 'nx:run-commands',
    cache: true,
    options: { command: `node tools/build.mjs ${project}` },
    configurations: {
      production: { command: `node tools/build.mjs ${project} production` },
    },
  });
  const projects: Record<string, object> = {
    a: {},
    b: { build: build('b') },
    c: {
      build: build('c'),
      lint: {
        executor: 'nx:run-commands',
        options: { command: 'node tools/lint.mjs' },
      },
    },
  };
  await toolPackages(
    repo.root,
    ['nx', '@nx', 'typescript'],
    Object.keys(projects).map((name) => ({
      folder: `packages/${name}`,
      name: `@probe/${name}`,
    })),
  );
  for (const [name, targets] of Object.entries(projects)) {
    await repo.write(
      `packages/${name}/package.json`,
      `${JSON.stringify({ name: `@probe/${name}`, version: '0.0.0', type: 'module', nx: { targets } })}\n`,
    );
    await repo.write(`packages/${name}/index.js`, 'export const value = 1;\n');
  }
  return repo;
}

const build = `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build()]);
`;

test('an uncommitted fix in the working tree does not pass a broken pushed commit', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  await repo.write('packages/c/index.js', 'export const value = "BROKEN";\n');
  const head = await repo.commit('break c');
  await repo.write('packages/c/index.js', 'export const value = 2;\n');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(
      `^build\\s+${head.slice(0, 7)}: 1 of 2 tasks failed: @probe/c:build$`,
      'm',
    ),
  );
  assert.match(result.stderr, /^✖ push stopped by the pre-push hook$/m);
  assert.equal(
    await repo.gitIn(repo.top, '--git-dir', repo.remote, 'rev-list', '--all'),
    '',
    'The remote must get no commit',
  );
});

test('an uncommitted break in a workspace dependency does not block a good push, the build uses the installed packages, and the snapshot is gone after the build', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  const head = await repo.commit('good');
  // b's build reads a through node_modules/@probe/a.
  await repo.write('packages/a/index.js', 'export const value = "BROKEN";\n');
  const record = join(repo.top, 'snapshot-folder');

  // Act
  const result = await push(
    repo,
    { PROBE_RECORD: record },
    '--quiet',
    'origin',
    'main',
  );

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(
      `^build\\s+${head.slice(0, 7)}: built 2 projects, 0 of 2 tasks from cache$`,
      'm',
    ),
  );
  assert.doesNotMatch(result.stderr, /installing/, 'No install drift');
  const snapshot = await readFile(record, 'utf8');
  assert.notEqual(snapshot, repo.root, 'The build ran in a snapshot');
  assert.equal(existsSync(snapshot), false, 'The snapshot must be deleted');
  assert.equal(
    (
      await repo.gitIn(repo.top, '--git-dir', repo.remote, 'rev-parse', 'main')
    ).trim(),
    head,
  );
});

test('a failing build stops the push, names each failed task, and shows the last 20 lines of the output of each, then the number of the other lines and the file of the full output', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  await repo.write('packages/a/index.js', 'export const value = "BROKEN";\n');
  await repo.write('packages/c/index.js', 'export const value = "BROKEN";\n');
  const head = await repo.commit('break b and c');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  const header = new RegExp(
    `^build\\s+${head.slice(0, 7)}: 2 of 2 tasks failed: (\\S+), (\\S+)$`,
    'm',
  ).exec(result.stderr);
  assert.ok(header, result.stderr);
  assert.deepEqual(
    new Set([header[1], header[2]]),
    new Set(['@probe/b:build', '@probe/c:build']),
  );
  // Each task's lines, under its name, with the file of its full output.
  const shown = await Promise.all(
    ['b', 'c'].map(async (project) => {
      const block =
        new RegExp(
          `^ {12}@probe/${project}:build\\n((?: {12}(?!@probe/).*\\n)+)`,
          'm',
        ).exec(result.stderr)?.[1] ?? '';
      const file = /^ {12}… \d+ more lines in (\S+)$/m.exec(block)?.[1] ?? '';
      return {
        lines: block.replace(file, '<file>'),
        full: await readFile(file, 'utf8'),
      };
    }),
  );
  assert.deepEqual(
    shown.map(({ lines }) => lines),
    ['b', 'c'].map(
      (project) =>
        `${Array.from({ length: 19 }, (_, index) => `            error ${index + 11} in ${project}\n`).join('')}            Warning: command "node tools/build.mjs ${project} production" exited with non-zero status code\n            … 11 more lines in <file>\n`,
    ),
    result.stderr,
  );
  assert.deepEqual(
    shown.map(({ full }) => /error 0 in [bc]/.exec(full)?.[0]),
    ['error 0 in b', 'error 0 in c'],
    'The named file holds the full output',
  );
});

test('a failed node:test task shows its failing tests, not the passing tests before them, at most 20 lines, and names the file of its full output', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(
    folder.path,
    `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build({ targets: ['test'] })]);
`,
  );
  await repo.write(
    'packages/c/package.json',
    `${JSON.stringify({ name: '@probe/c', version: '0.0.0', type: 'module', nx: { targets: { test: { executor: 'nx:run-commands', options: { command: 'node --test packages/c/probe.test.mjs' } } } } })}\n`,
  );
  await repo.write(
    'packages/c/probe.test.mjs',
    `import assert from 'node:assert/strict';
import { test } from 'node:test';
for (let index = 0; index < 30; index++) test(\`passes \${index}\`, () => {});
test('denies a cp of a tracked file', () => {
  assert.equal('copied', 'denied');
});
`,
  );
  const head = await repo.commit('a failing test');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  const shown = new RegExp(
    `^build\\s+${head.slice(0, 7)}: 1 of 1 tasks failed: @probe/c:test\\n((?: {12}.*\\n)+)`,
    'm',
  ).exec(result.stderr);
  assert.ok(shown, result.stderr);
  const lines = (shown[1] ?? '').trimEnd().split('\n');
  assert.equal(lines[0], '            ✖ failing tests:', result.stderr);
  assert.ok(
    lines.some((line) => /^ {12}✖ denies a cp of a tracked file /.test(line)),
    result.stderr,
  );
  assert.ok(
    lines.some((line) => line.includes('AssertionError')),
    result.stderr,
  );
  assert.ok(!lines.some((line) => line.includes('✔ passes')), result.stderr);
  const note = /^ {12}… (\d+) more lines in (\S+)$/.exec(lines.at(-1) ?? '');
  assert.ok(note, result.stderr);
  assert.equal(lines.length - 1, 20, result.stderr);
  const [, count = '', file = ''] = note;
  const output = stripVTControlCharacters(await readFile(file, 'utf8'))
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  assert.match(output[0] ?? '', /^> /, 'nx echoes the command first');
  assert.match(output.join('\n'), /✔ passes 0/);
  assert.equal(
    Number(count),
    output.length - 1 - 20,
    'The count is the lines of the output, without the echoed command, that are not shown',
  );
});

test('a push that only deletes refs is skipped and goes through', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main', 'main:refs/heads/copy');

  // Act
  const result = await repo.push('--quiet', 'origin', '--delete', 'copy');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^build\s+skipped: the push only deletes refs$/m);
});

test('a push that sends no commit, since the remote has the branch at its commit, is skipped with that reason and goes through', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^build\s+skipped: the push sends no commit$/m);
});

test('a push of a commit that the remote has already is skipped and goes through', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  const head = await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main:refs/heads/copy');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(
      `^build\\s+skipped: the remote already has ${head.slice(0, 7)}$`,
      'm',
    ),
  );
});

test('a pushed commit without package-lock.json stops the push with the setup error', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  await rm(join(repo.root, 'package-lock.json'));
  const head = await repo.commit('no lockfile');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(
      `^build\\s+${head.slice(0, 7)} has no package-lock.json; Build works with npm workspaces\\n✖ push stopped by the pre-push hook$`,
      'm',
    ),
  );
});

test('a second pre-push build in the same repo waits for the first, prints that it waits, and both pushes go through', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  const head = await repo.commit('first');
  const second = join(repo.top, 'second.git');
  await repo.gitIn(repo.top, 'init', '--quiet', '--bare', second);
  await repo.git('remote', 'add', 'second', second);
  await using otherFolder = await new TemporaryFiles().directory('git-hooks-');
  const other = await workspace(otherFolder.path, build);
  await other.commit('first');
  const gate = join(repo.top, 'gate');
  const first = push(repo, { PROBE_GATE: gate }, '--quiet', 'origin', 'main');
  await waitFor(() => assert.ok(existsSync(`${gate}.started`)), {
    signal: t.signal,
  });

  // Act
  await using waiting = await gitPush(
    repo,
    { PROBE_AFTER: gate },
    '--quiet',
    'second',
    'main',
  ).start({ stdin: 'ignore', stdout: 'ignore', signal: t.signal });
  await waitFor(() => assert.match(waiting.stderrTail(), /waiting/), {
    signal: t.signal,
  });
  // The gate stays closed for a whole push of the same workspace in another
  // repo, which begins after the second build. A second build that does not
  // wait does the same work, so it writes `<gate>.second` and fails.
  const unblocked = await other.push('--quiet', 'origin', 'main');
  const ranBesideFirst = existsSync(`${gate}.second`);
  await writeFile(`${gate}.release`, 'released');
  const [one, ended] = await Promise.all([first, waiting.ended]);
  const two = { code: ended.exitCode, stderr: waiting.stderrTail() };

  // Assert
  assert.equal(unblocked.code, 0, unblocked.stderr);
  assert.match(unblocked.stderr, /: built 2 projects, 0 of 2 tasks from cache/);
  assert.equal(
    ranBesideFirst,
    false,
    'The second build must not start its tasks beside the first',
  );
  assert.equal(one.code, 0, one.stderr);
  assert.equal(two.code, 0, two.stderr);
  assert.match(
    two.stderr,
    /^build\s+waiting for another pre-push build in this repo$/m,
  );
  assert.match(
    two.stderr,
    new RegExp(`^build\\s+${head.slice(0, 7)}: built 2 projects`, 'm'),
  );
});

test('a push of several refs gives one line for each pushed commit, builds a commit sent to two refs one time, and stops at a failed commit', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  const old = await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.write('packages/b/notes.md', 'notes\n');
  const good = await repo.commit('second');
  await repo.git('switch', '--quiet', '--create', 'broken');
  await repo.write('packages/c/index.js', 'export const value = "BROKEN";\n');
  const broken = await repo.commit('break c');

  // Act
  const result = await repo.push(
    '--quiet',
    'origin',
    'main',
    'main:refs/heads/also',
    `${old}:refs/heads/copy`,
    'broken',
  );

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  const lines = result.stderr.split('\n');
  const builtLines = lines.filter((line) =>
    line.includes(`${good.slice(0, 7)}: built`),
  );
  assert.equal(builtLines.length, 1, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(
      `^(build| )\\s+skipped: the remote already has ${old.slice(0, 7)}$`,
      'm',
    ),
  );
  assert.match(
    result.stderr,
    new RegExp(
      `^(build| )\\s+${broken.slice(0, 7)}: 1 of 2 tasks failed: @probe/c:build$`,
      'm',
    ),
  );
  assert.equal(
    await repo.gitIn(repo.top, '--git-dir', repo.remote, 'rev-parse', 'main'),
    `${old}\n`,
    'The remote must get none of the refs',
  );
});

test('a push of two new heads builds one after the other, and the snapshot of the first head is gone before the second head builds', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  await repo.commit('first');
  await repo.git('switch', '--quiet', '--create', 'other');
  await repo.write('packages/b/notes.md', 'notes\n');
  await repo.commit('second');
  const folders = join(repo.top, 'snapshot-folders');

  // Act
  const result = await push(
    repo,
    { PROBE_FOLDERS: folders },
    '--quiet',
    'origin',
    'main',
    'other',
  );

  // Assert
  assert.equal(result.code, 0, result.stderr);
  const lines = (await readFile(folders, 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.split('\t'));
  const snapshots = new Set(
    lines.map(([path = '']) => path.slice(0, path.indexOf('/tree'))),
  );
  assert.equal(snapshots.size, 2, 'Each head builds in a snapshot of its own');
  assert.deepEqual(
    lines.map(([, alive]) => alive),
    lines.map(() => ''),
    'No build may see the snapshot of an earlier head',
  );
});

test('Build runs its targets with the production configuration and gives env to nx', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(
    folder.path,
    `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build({ targets: ['lint', 'build'], parallel: 1, env: { PROBE_ENV: 'yes' } })]);
`,
  );
  const head = await repo.commit('first');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(
      `^build\\s+${head.slice(0, 7)}: built 2 projects, 0 of 3 tasks from cache$`,
      'm',
    ),
  );
});

test('Build without env builds with NODE_ENV=production', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  await repo.commit('first');
  const record = join(repo.top, 'node-env');

  // Act
  const result = await push(
    repo,
    { PROBE_NODE_ENV: record },
    '--quiet',
    'origin',
    'main',
  );

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(record, 'utf8'), 'production');
});

test('Build with an env that has no NODE_ENV builds with NODE_ENV=production', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(
    folder.path,
    `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build({ env: { PROBE_ENV: 'yes' } })]);
`,
  );
  await repo.commit('first');
  const record = join(repo.top, 'node-env');

  // Act
  const result = await push(
    repo,
    { PROBE_NODE_ENV: record },
    '--quiet',
    'origin',
    'main',
  );

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(record, 'utf8'), 'production');
});

test('the NODE_ENV of env wins over NODE_ENV=production', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(
    folder.path,
    `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build({ env: { NODE_ENV: 'development' } })]);
`,
  );
  await repo.commit('first');
  const record = join(repo.top, 'node-env');

  // Act
  const result = await push(
    repo,
    { PROBE_NODE_ENV: record },
    '--quiet',
    'origin',
    'main',
  );

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(record, 'utf8'), 'development');
});

test('a second push gets its unchanged tasks from the nx cache of the state folder, and the .nx folder of the working tree stays absent', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  await repo.commit('first');
  const first = await repo.push('--quiet', 'origin', 'main');
  assert.equal(first.code, 0, first.stderr);
  await repo.write('README.md', 'not an input of a project\n');
  const head = await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(
      `^build\\s+${head.slice(0, 7)}: built 2 projects, 2 of 2 tasks from cache$`,
      'm',
    ),
  );
  assert.equal(existsSync(join(repo.root, '.nx')), false);
});

test('nx that fails before it runs a task stops the push with its exit code and its output', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, build);
  await repo.write('nx.json', '{ "targetDefaults": \n');
  const head = await repo.commit('break nx.json');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(
      `^build\\s+${head.slice(0, 7)}: nx exited with \\d+\\n {12}\\S`,
      'm',
    ),
  );
  assert.match(result.stderr, /^✖ push stopped by the pre-push hook$/m);
});
