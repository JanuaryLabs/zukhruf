import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { isolatedEnvironment } from './testing/hooked-repository.ts';
import { repository } from './testing/pre-commit-repository.ts';
import { probeTarball } from './testing/probe-tarball.ts';

// A step that reads the node_modules of the snapshot of the staged commit,
// with packages: the version and the code of probe-dep, what the install
// script of scripted-dep saw, and the version of probe-dep that Node resolves
// from each project folder of the snapshot.
const showPackages = `import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { type Commit, Step, preCommit } from '@zukhruf/git-hooks';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
const resolved = (project: string) => {
  try {
    const path = createRequire(join(project, 'package.json')).resolve('probe-dep/package.json');
    return JSON.parse(readFileSync(path, 'utf8')).version;
  } catch {
    return null;
  }
};
class Show extends Step<Commit> {
  readonly name = 'packages';
  async run(commit: Commit) {
    const snapshot = await commit.snapshot({ packages: true });
    const modules = join(snapshot.folder, 'node_modules');
    const probe = read(join(modules, 'probe-dep/package.json'));
    return this.pass(JSON.stringify({
      hookIndex: 'GIT_INDEX_FILE' in process.env,
      probe: probe === null ? null : JSON.parse(probe).version,
      code: read(join(modules, 'probe-dep/index.js')),
      seen: JSON.parse(read(join(modules, 'scripted-dep/seen.json')) ?? 'null'),
      from: Object.fromEntries(
        ['.', 'tool', 'packages/w']
          .filter((project) => existsSync(join(snapshot.folder, project, 'package.json')))
          .map((project) => [project, resolved(join(snapshot.folder, project))]),
      ),
    }));
  }
}
await preCommit([new Show()]);
`;

function shown(stderr: string): Record<string, unknown> {
  const line = /^packages\s+(\{.*\})$/m.exec(stderr);
  assert.ok(line, `The hook must print what the step saw:\n${stderr}`);
  const value: unknown = JSON.parse(line[1] ?? '');
  if (typeof value !== 'object' || value === null) throw new TypeError(stderr);
  return Object.fromEntries(Object.entries(value));
}

const installing =
  /^packages\s+the staged commit: the installed packages differ from package-lock\.json; installing it with npm ci \(first time for this lockfile\)$/m;

// A repo in `top/repo` whose dependencies are tarballs in `top/tarballs`, so
// no install reaches the registry: probe-dep 1.0.0 and 2.0.0, and
// scripted-dep, whose install script writes seen.json in its folder with what
// it sees of the environment. The repo approves scripted-dep in
// `allowScripts`, as `npm install-scripts approve` writes it.
// `install(dependencies, fields)` sets the dependencies and other fields of
// package.json, and runs `npm install` with no scripts, as a person does.
async function npmRepository(top: string) {
  const root = join(top, 'repo');
  await mkdir(root);
  const repo = await repository(root, showPackages);
  const environment = isolatedEnvironment(root);
  const npm = async (cwd: string, ...args: string[]) => {
    const run = await new Command(
      'npm',
      [...args, '--offline', '--no-audit', '--no-fund'],
      { env: environment, clock: globalThis, cwd },
    ).run();
    if (run.exitCode !== 0) throw new ExitError('npm', run);
  };
  const tarball = {
    probe1: await probeTarball(top, environment, {
      name: 'probe-dep',
      version: '1.0.0',
    }),
    probe2: await probeTarball(top, environment, {
      name: 'probe-dep',
      version: '2.0.0',
    }),
    scripted: await probeTarball(top, environment, {
      name: 'scripted-dep',
      version: '1.0.0',
      scripts: {
        install: `node -e "require('fs').writeFileSync('seen.json', JSON.stringify({ index: 'GIT_INDEX_FILE' in process.env, global: process.env.GIT_CONFIG_GLOBAL }))"`,
      },
    }),
  };
  await repo.write('.gitignore', 'node_modules\n');
  const install = async (
    dependencies: Record<string, string>,
    fields: Readonly<{ workspaces?: readonly string[] }> = {},
  ) => {
    await repo.write(
      'package.json',
      `${JSON.stringify({
        name: 'probe',
        private: true,
        ...fields,
        dependencies,
        allowScripts: { [tarball.scripted]: true },
      })}\n`,
    );
    await npm(root, 'install', '--ignore-scripts');
  };
  return { ...repo, tarball, install, npm };
}

// A project in `project` (`tool` by default), outside the workspaces of the
// root, with its own package.json and package-lock.json that install
// probe-dep 2.0.0, installed in the repo as its own install target does it.
async function nestedProject(
  repo: Awaited<ReturnType<typeof npmRepository>>,
  project = 'tool',
) {
  await mkdir(join(repo.root, project));
  await repo.write(
    `${project}/package.json`,
    `${JSON.stringify({
      name: basename(project),
      private: true,
      dependencies: { 'probe-dep': repo.tarball.probe2 },
    })}\n`,
  );
  await repo.npm(join(repo.root, project), 'install', '--ignore-scripts');
}

test('a repo whose lockfile has no entry for the root, as npm writes it for a package.json with no name and no dependency, resolves the packages of its node_modules in the snapshot (#3434)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await repo.npm(repo.root, 'install');
  const lockfile = await readFile(join(repo.root, 'package-lock.json'), 'utf8');
  assert.doesNotMatch(lockfile, /"":/);
  await mkdir(join(repo.root, 'node_modules/probe-dep'), { recursive: true });
  await repo.write('node_modules/.package-lock.json', lockfile);
  await repo.write(
    'node_modules/probe-dep/package.json',
    '{ "name": "probe-dep", "version": "1.0.0" }\n',
  );
  await repo.git('add', '.gitignore', 'package.json', 'package-lock.json');

  // Act
  const result = await repo.commit('no root entry');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(shown(result.stderr).from, { '.': '1.0.0' });
});

test('a project with its own lockfile outside the workspaces, whose installed packages match it, resolves the packages of its own install in the snapshot, and the root resolves its own', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await repo.install({ 'probe-dep': repo.tarball.probe1 });
  await nestedProject(repo);
  await repo.git(
    'add',
    '.gitignore',
    'package.json',
    'package-lock.json',
    'tool/package.json',
    'tool/package-lock.json',
  );

  // Act
  const result = await repo.commit('tool');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /installing/);
  assert.deepEqual(shown(result.stderr).from, { '.': '1.0.0', tool: '2.0.0' });
});

test('a project with its own lockfile outside the workspaces, with no installed packages, gets an install of its lockfile, with a notice that names the lockfile, and resolves the packages of that install in the snapshot', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await repo.install({ 'probe-dep': repo.tarball.probe1 });
  await nestedProject(repo);
  await repo.git(
    'add',
    '.gitignore',
    'package.json',
    'package-lock.json',
    'tool/package.json',
    'tool/package-lock.json',
  );
  await rm(join(repo.root, 'tool/node_modules'), { recursive: true });

  // Act
  const result = await repo.commit('tool');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^packages\s+the staged commit: the installed packages differ from tool\/package-lock\.json; installing it with npm ci \(first time for this lockfile\)$/m,
  );
  assert.doesNotMatch(result.stderr, installing);
  assert.deepEqual(shown(result.stderr).from, { '.': '1.0.0', tool: '2.0.0' });
});

test('a commit whose root lockfile and two nested lockfiles all have no installed packages installs all three, and the next commit, with the same lockfiles, uses the three installs again (#7018)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await repo.install({ 'probe-dep': repo.tarball.probe1 });
  await nestedProject(repo, 'tool');
  await nestedProject(repo, 'tool2');
  await repo.git(
    'add',
    '.gitignore',
    'package.json',
    'package-lock.json',
    'tool/package.json',
    'tool/package-lock.json',
    'tool2/package.json',
    'tool2/package-lock.json',
  );
  for (const project of ['.', 'tool', 'tool2'])
    await rm(join(repo.root, project, 'node_modules'), { recursive: true });
  const first = await repo.commit('three lockfiles');
  assert.equal(first.code, 0, first.stderr);
  await repo.write('notes.txt', 'notes\n');
  await repo.git('add', 'notes.txt');

  // Act
  const second = await repo.commit('notes');

  // Assert
  assert.match(first.stderr, installing);
  assert.deepEqual(
    ['tool', 'tool2'].filter(
      (project) =>
        !new RegExp(
          `^packages\\s+the staged commit: the installed packages differ from ${project}/package-lock\\.json; installing it`,
          'm',
        ).test(first.stderr),
    ),
    [],
    first.stderr,
  );
  assert.equal(second.code, 0, second.stderr);
  assert.doesNotMatch(
    second.stderr,
    /installing/,
    'Each lockfile keeps its install',
  );
  assert.deepEqual(shown(second.stderr).from, {
    '.': '1.0.0',
    tool: '2.0.0',
  });
});

test('a workspace of the root with a lockfile of its own gets no install of that lockfile: it resolves the packages of the root install', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await nestedProject(repo);
  await mkdir(join(repo.root, 'packages/w'), { recursive: true });
  await repo.write(
    'packages/w/package.json',
    `${JSON.stringify({
      name: 'w',
      private: true,
      dependencies: { 'probe-dep': repo.tarball.probe1 },
    })}\n`,
  );
  await repo.write(
    'packages/w/package-lock.json',
    await readFile(join(repo.root, 'tool/package-lock.json'), 'utf8'),
  );
  await repo.write(
    'package.json',
    `${JSON.stringify({ name: 'probe', private: true, workspaces: ['packages/*'] })}\n`,
  );
  await repo.npm(repo.root, 'install', '--ignore-scripts');
  await repo.git(
    'add',
    '.gitignore',
    'package.json',
    'package-lock.json',
    'packages/w/package.json',
    'packages/w/package-lock.json',
  );

  // Act
  const result = await repo.commit('workspace');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /installing/);
  assert.deepEqual(shown(result.stderr).from, {
    '.': '1.0.0',
    'packages/w': '1.0.0',
  });
});

test('a project with its own lockfile that the workspaces exclude with ! resolves the packages of its own install in the snapshot (#3434)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await mkdir(join(repo.root, 'packages'));
  await nestedProject(repo, 'packages/w');
  await repo.install(
    { 'probe-dep': repo.tarball.probe1 },
    { workspaces: ['packages/*', '!packages/w'] },
  );
  await repo.git(
    'add',
    '.gitignore',
    'package.json',
    'package-lock.json',
    'packages/w/package.json',
    'packages/w/package-lock.json',
  );

  // Act
  const result = await repo.commit('packages/w');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(shown(result.stderr).from, {
    '.': '1.0.0',
    'packages/w': '2.0.0',
  });
});

test('a folder with its own lockfile that the workspaces exclude with ! and name again after that is a workspace, as npm reads it: it resolves the packages of the root install (#3434)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await mkdir(join(repo.root, 'packages'));
  // The lockfile of packages/w names probe-dep 2.0.0, and its package.json
  // names 1.0.0.
  await nestedProject(repo, 'packages/w');
  await rm(join(repo.root, 'packages/w/node_modules'), { recursive: true });
  await repo.write(
    'packages/w/package.json',
    `${JSON.stringify({
      name: 'w',
      private: true,
      dependencies: { 'probe-dep': repo.tarball.probe1 },
    })}\n`,
  );
  await repo.install(
    { 'probe-dep': repo.tarball.probe1 },
    { workspaces: ['packages/*', '!packages/w', 'packages/w'] },
  );
  await repo.git(
    'add',
    '.gitignore',
    'package.json',
    'package-lock.json',
    'packages/w/package.json',
    'packages/w/package-lock.json',
  );

  // Act
  const result = await repo.commit('packages/w');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(shown(result.stderr).from, {
    '.': '1.0.0',
    'packages/w': '1.0.0',
  });
});

test('a workspace in a folder whose name starts with two dots is read from the staged commit, not from the working tree that a peer edits (#10282)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, showPackages);
  await mkdir(join(repo.root, '..tools/probe-dep'), { recursive: true });
  await mkdir(join(repo.root, 'node_modules'));
  await repo.write('.gitignore', 'node_modules\n');
  await repo.write(
    'package.json',
    `${JSON.stringify({ name: 'probe', private: true, type: 'module', workspaces: ['..tools/*'] })}\n`,
  );
  await repo.write(
    '..tools/probe-dep/package.json',
    `${JSON.stringify({ name: 'probe-dep', version: '1.0.0' })}\n`,
  );
  await repo.write('..tools/probe-dep/index.js', "exports.v = 'staged';\n");
  // The lockfile and the install, as npm writes them for the workspace.
  const packages = {
    '..tools/probe-dep': { name: 'probe-dep', version: '1.0.0' },
    'node_modules/probe-dep': { resolved: '..tools/probe-dep', link: true },
  };
  await repo.write(
    'package-lock.json',
    `${JSON.stringify({
      name: 'probe',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'probe', workspaces: ['..tools/*'] },
        ...packages,
      },
    })}\n`,
  );
  await repo.write(
    'node_modules/.package-lock.json',
    `${JSON.stringify({ name: 'probe', lockfileVersion: 3, requires: true, packages })}\n`,
  );
  await symlink(
    '../..tools/probe-dep',
    join(repo.root, 'node_modules/probe-dep'),
  );
  await repo.git('add', '.');
  // A peer edits the workspace, and does not stage it.
  await repo.write('..tools/probe-dep/index.js', "exports.v = 'peer';\n");

  // Act
  const result = await repo.commit('a workspace in ..tools');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(shown(result.stderr).code, "exports.v = 'staged';\n");
});

test('npm in the install of the staged lockfile gets the tool environment: an install script of a dependency sees no GIT_INDEX_FILE, and the other variables of the hook', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await repo.install({ 'scripted-dep': repo.tarball.scripted });
  await repo.git('add', '.gitignore', 'package.json', 'package-lock.json');
  await rm(join(repo.root, 'node_modules'), { recursive: true });

  // Act
  const result = await repo.commit('first');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, installing);
  const seen = shown(result.stderr);
  assert.equal(seen.hookIndex, true, 'git must give the hook GIT_INDEX_FILE');
  assert.deepEqual(seen.seen, { index: false, global: '/dev/null' });
});

test('a snapshot with packages of the staged commit uses the packages of the staged lockfile, not the install of a peer that changed the lockfile and did not stage it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await repo.install({ 'probe-dep': repo.tarball.probe1 });
  await repo.git('add', '.gitignore', 'package.json', 'package-lock.json');
  // A peer installs another version, and does not stage it.
  await repo.install({ 'probe-dep': repo.tarball.probe2 });

  // Act
  const result = await repo.commit('first');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, installing);
  assert.equal(shown(result.stderr).probe, '1.0.0');
});

test('a commit that changes only .npmrc gets a new install, a commit that changes neither the lockfile nor .npmrc uses the install again, and a byte moved from the end of the lockfile to the start of .npmrc makes a new install', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await npmRepository(folder.path);
  await repo.install({ 'probe-dep': repo.tarball.probe1 });
  await rm(join(repo.root, 'node_modules'), { recursive: true });
  const commitWith = async (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      await repo.write(path, content);
      await repo.git('add', path);
    }
    const result = await repo.commit(Object.keys(files).join(' '));
    assert.equal(result.code, 0, result.stderr);
    return result.stderr;
  };
  const lockfile = await readFile(join(repo.root, 'package-lock.json'), 'utf8');
  assert.ok(lockfile.endsWith('\n'));
  await repo.git('add', '.gitignore', 'package.json', 'package-lock.json');
  const first = await commitWith({ '.npmrc': 'fund=false\n' });

  // Act
  const same = await commitWith({ 'notes.txt': 'notes\n' });
  const npmrc = await commitWith({ '.npmrc': 'fund=false\naudit=false\n' });
  const moved = await commitWith({
    'package-lock.json': lockfile.slice(0, -1),
    '.npmrc': '\nfund=false\naudit=false\n',
  });

  // Assert
  assert.match(first, installing);
  assert.doesNotMatch(same, /installing/, 'The same two files use one install');
  assert.match(npmrc, installing, 'A new .npmrc needs a new install');
  assert.match(moved, installing, 'Other files need another install');
  assert.equal(shown(moved).probe, '1.0.0');
});

test('the install has each file of the commit that npm reads: the patch file of patchedDependencies and .npm-extension.cjs', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const root = join(folder.path, 'repo');
  await mkdir(root);
  const repo = await repository(root, showPackages);
  const environment = isolatedEnvironment(root);
  // npm@latest, as the hook installs: npm 11, which the PATH can hold first,
  // does not apply the patch, and writes no `patched` entry in the lockfile.
  const npm = async (...args: string[]) => {
    const run = await new Command(
      'npx',
      ['--yes', 'npm@latest', ...args, '--no-audit', '--no-fund'],
      { env: environment, clock: globalThis, cwd: root },
    ).run();
    if (run.exitCode !== 0) throw new ExitError('npm', run);
  };
  // npm patches only a dependency from a registry, and npm 12 refuses a
  // tarball from another URL, so the lockfile resolves probe-dep from the
  // default registry, from which npx also gets npm@latest. The tarball is in
  // the npm cache, which npm reads by the integrity of the lockfile, so no
  // install fetches it: the setup installs offline.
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
    { env: environment, clock: globalThis, cwd: source },
  ).run();
  if (pack.exitCode !== 0) throw new ExitError('npm pack', pack);
  const tarball = join(folder.path, 'probe-dep-1.0.0.tgz');
  await repo.write('.npmrc', `cache=${join(folder.path, 'npm-cache')}\n`);
  await npm('cache', 'add', tarball);
  await repo.write('.gitignore', 'node_modules\n');
  await repo.write(
    'package.json',
    `${JSON.stringify({
      name: 'probe',
      private: true,
      dependencies: { 'probe-dep': '1.0.0' },
      patchedDependencies: {
        'probe-dep@1.0.0': 'patches/probe-dep@1.0.0.patch',
      },
    })}\n`,
  );
  await mkdir(join(root, 'patches'));
  await repo.write(
    'patches/probe-dep@1.0.0.patch',
    "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-exports.v = 'original';\n+exports.v = 'patched';\n",
  );
  await repo.write(
    '.npm-extension.cjs',
    'module.exports = { transformManifest: (manifest) => manifest };\n',
  );
  await repo.write(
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
  // npm records the hash of the patch and of the extension in the lockfile.
  await npm('install', '--offline');
  await repo.git(
    'add',
    '.gitignore',
    '.npmrc',
    '.npm-extension.cjs',
    'package.json',
    'package-lock.json',
    'patches',
  );
  await rm(join(root, 'node_modules'), { recursive: true });

  // Act
  const result = await repo.commit('patched');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, installing);
  assert.equal(shown(result.stderr).code, "exports.v = 'patched';\n");
});

test(
  'a build in a snapshot with packages emits the declaration that the same build emits in the checkout: a type of a dependency of a dependency is named by its package name (#4555)',
  { todo: '#4555' },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('git-hooks-');
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    const root = join(folder.path, 'repo');
    await mkdir(root);
    const repo = await repository(
      root,
      `import { type Commit, Step, preCommit } from '@zukhruf/git-hooks';
class Declarations extends Step<Commit> {
  readonly name = 'declarations';
  async run(commit: Commit) {
    try {
      const generated = await commit.generate(['packages/client/dist/**'], async (snapshot) => {
        const tsc = await snapshot.run('node', [${JSON.stringify(tsc)}, '-p', 'packages/client']);
        if (tsc.status !== 0) throw new Error(tsc.stdout + tsc.stderr);
      });
      return generated.kind === 'staged' ? this.pass('emitted') : this.fail(generated.reason);
    } catch (error) {
      if (!Error.isError(error)) throw error;
      return this.fail(error.message);
    }
  }
}
await preCommit([new Declarations()]);
`,
    );
    const environment = isolatedEnvironment(root);
    const npm = async (cwd: string, ...args: string[]) => {
      const run = await new Command(
        'npm',
        [...args, '--offline', '--no-audit', '--no-fund'],
        { env: environment, clock: globalThis, cwd },
      ).run();
      if (run.exitCode !== 0) throw new ExitError('npm', run);
    };
    const tarballs = join(folder.path, 'tarballs');
    await mkdir(tarballs);
    const pack = async (
      name: string,
      dependencies: Record<string, string>,
      declarations: string,
    ) => {
      const source = join(folder.path, 'sources', name);
      await mkdir(source, { recursive: true });
      await writeFile(
        join(source, 'package.json'),
        JSON.stringify({
          name,
          version: '1.0.0',
          types: 'index.d.ts',
          dependencies,
        }),
      );
      await writeFile(join(source, 'index.d.ts'), declarations);
      await npm(source, 'pack', '--pack-destination', tarballs);
      return `file:${join(tarballs, `${name}-1.0.0.tgz`)}`;
    };
    // npm hoists leaf, and only the declarations of dep import it, as only
    // @types/node imports undici-types in the build of thing.
    const leaf = await pack(
      'leaf',
      {},
      'export interface Thing { readonly a: number }\n',
    );
    const dep = await pack(
      'dep',
      { leaf },
      "import type { Thing } from 'leaf';\nexport declare function make(): Thing;\n",
    );
    await repo.write('.gitignore', 'node_modules\n');
    await repo.write(
      'package.json',
      `${JSON.stringify({ name: 'probe', private: true, type: 'module', workspaces: ['packages/*'] })}\n`,
    );
    await mkdir(join(root, 'packages/client/src'), { recursive: true });
    await repo.write(
      'packages/client/package.json',
      `${JSON.stringify({ name: '@probe/client', version: '0.0.0', type: 'module', dependencies: { dep } })}\n`,
    );
    await repo.write(
      'packages/client/tsconfig.json',
      `${JSON.stringify({
        compilerOptions: {
          module: 'nodenext',
          strict: true,
          declaration: true,
          emitDeclarationOnly: true,
          rootDir: 'src',
          outDir: 'dist',
        },
        include: ['src'],
      })}\n`,
    );
    await repo.write(
      'packages/client/src/index.ts',
      "import { make } from 'dep';\nexport const made = make();\n",
    );
    await npm(root, 'install', '--ignore-scripts');
    await repo.git(
      'add',
      '.gitignore',
      'package.json',
      'package-lock.json',
      'packages/client',
    );
    const checkoutDist = join(folder.path, 'checkout-dist');
    const compile = await new Command(
      'node',
      [tsc, '-p', 'packages/client', '--outDir', checkoutDist],
      { env: environment, clock: globalThis, cwd: root },
    ).run();
    if (compile.exitCode !== 0) throw new ExitError('tsc', compile);
    const inCheckout = await readFile(join(checkoutDist, 'index.d.ts'), 'utf8');
    assert.match(inCheckout, /import\("leaf"\)\.Thing/);

    // Act
    const result = await repo.commit('client');

    // Assert
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      await repo.git('show', 'HEAD:packages/client/dist/index.d.ts'),
      inCheckout,
    );
  },
);
