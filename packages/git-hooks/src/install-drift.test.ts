import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import { hookedGit, installHook } from './testing/hooked-repository.ts';
import { repository } from './testing/pre-push-repository.ts';
import { probeTarball } from './testing/probe-tarball.ts';

// A repo whose scripts leave a mark in the folder PROBE_MARKS when they run.
async function markingRepository(top: string, hook: string) {
  const marks = join(top, 'marks');
  await mkdir(marks);
  return {
    ...(await repository(top, hook, { PROBE_MARKS: marks })),
    marks,
  };
}

// An npm workspace whose dependencies are tarballs in the temp folder, so no
// install reaches the registry: probe-dep 1.0.0 and 2.0.0, scripted-dep with
// an install script that writes built.txt into its folder, and extra-dep. The
// root and the workspace package @probe/ws have scripts that leave a mark.
// The repo approves scripted-dep in `allowScripts` of package.json, with the
// key that `npm install-scripts approve` writes. npm 12 runs no install script
// of a dependency that the repo does not approve. npm 11 ignores the field.
// `install(dependencies)` sets the dependencies of package.json and runs
// `npm install` the way a person does, with no scripts.
async function workspace(folder: string, hook: string) {
  const repo = await markingRepository(folder, hook);
  const npm = async (cwd: string, ...args: string[]) => {
    const run = await new Command(
      'npm',
      [...args, '--offline', '--no-audit', '--no-fund'],
      { env: repo.environment, clock: globalThis, cwd },
    ).run();
    if (run.exitCode !== 0) throw new ExitError('npm', run);
  };
  const { top, environment } = repo;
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
        install: `node -e "require('fs').writeFileSync('built.txt', '')"`,
      },
    }),
    extra: await probeTarball(top, environment, {
      name: 'extra-dep',
      version: '1.0.0',
    }),
  };
  const mark = (name: string) =>
    `node -e "require('fs').writeFileSync(require('path').join(process.env.PROBE_MARKS, '${name}'), '')"`;
  await repo.write('.gitignore', 'node_modules\n');
  await repo.write(
    'packages/ws/package.json',
    `${JSON.stringify({
      name: '@probe/ws',
      version: '0.0.0',
      scripts: { install: mark('ws-install'), prepare: mark('ws-prepare') },
    })}\n`,
  );
  const install = async (dependencies: Record<string, string>) => {
    await repo.write(
      'package.json',
      `${JSON.stringify({
        name: 'probe',
        private: true,
        workspaces: ['packages/*'],
        scripts: {
          prepare: mark('root-prepare'),
          postinstall: mark('root-postinstall'),
        },
        dependencies,
        allowScripts: { [tarball.scripted]: true },
      })}\n`,
    );
    await npm(repo.root, 'install', '--ignore-scripts');
  };
  return { ...repo, tarball, install };
}

// A step that reads the node_modules of the snapshot of the pushed commit.
const inspect = `import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Inspect extends Step<Push> {
  readonly name = 'inspect';
  async run(push: Push) {
    const [update] = push.updates;
    if (update === undefined || update.kind === 'delete') return this.fail('no head');
    const seen = await push.snapshot(update.head, { packages: true }).then(async ({ folder }) => {
      const modules = join(folder, 'node_modules');
      return {
        probe: JSON.parse(readFileSync(join(modules, 'probe-dep/package.json'), 'utf8')).version,
        built: existsSync(join(modules, 'scripted-dep/built.txt')),
        extra: existsSync(join(modules, 'extra-dep')),
        workspace: realpathSync(join(modules, '@probe/ws')) === realpathSync(join(folder, 'packages/ws')),
      };
    }).catch((error: Error) => error);
    if (seen instanceof Error) return this.fail(seen.message.trimEnd());
    return this.pass(JSON.stringify(seen));
  }
}
await prePush([new Inspect()]);
`;

function seen(stderr: string): unknown {
  const line = /^inspect\s+(\{.*\})$/m.exec(stderr);
  assert.ok(line, stderr);
  return JSON.parse(line[1] ?? '');
}

const installing = (head: string) =>
  new RegExp(
    `^inspect\\s+${head.slice(0, 7)}: the installed packages differ from package-lock.json; installing it with npm ci \\(first time for this lockfile\\)$`,
    'm',
  );

test('a different installed version makes the snapshot use an install of the pushed lockfile, which ran the install scripts of the dependencies and no script of the repo', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, inspect);
  await repo.install({
    'probe-dep': repo.tarball.probe2,
    'scripted-dep': repo.tarball.scripted,
  });
  const head = await repo.commit('probe-dep 2');
  // A peer installs another version and does not commit it.
  await repo.install({
    'probe-dep': repo.tarball.probe1,
    'scripted-dep': repo.tarball.scripted,
  });

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, installing(head));
  assert.deepEqual(seen(result.stderr), {
    probe: '2.0.0',
    built: true,
    extra: false,
    workspace: true,
  });
  assert.deepEqual(
    await readdir(repo.marks),
    [],
    'No script of the repo or its workspace packages may run',
  );
});

test('a package that the pushed lockfile names and that is not installed makes the snapshot use an install of the pushed lockfile', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, inspect);
  await repo.install({
    'probe-dep': repo.tarball.probe1,
    'scripted-dep': repo.tarball.scripted,
  });
  const head = await repo.commit('two dependencies');
  await repo.install({ 'probe-dep': repo.tarball.probe1 });

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, installing(head));
  assert.deepEqual(seen(result.stderr), {
    probe: '1.0.0',
    built: true,
    extra: false,
    workspace: true,
  });
});

test('a repo with no node_modules gets an install of the pushed lockfile', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, inspect);
  await repo.install({
    'probe-dep': repo.tarball.probe1,
    'scripted-dep': repo.tarball.scripted,
  });
  const head = await repo.commit('first');
  await rm(join(repo.root, 'node_modules'), { recursive: true });

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, installing(head));
  assert.deepEqual(seen(result.stderr), {
    probe: '1.0.0',
    built: true,
    extra: false,
    workspace: true,
  });
});

test('an installed package that the pushed lockfile does not name makes the snapshot use an install without it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, inspect);
  await repo.install({
    'probe-dep': repo.tarball.probe1,
    'scripted-dep': repo.tarball.scripted,
  });
  const head = await repo.commit('first');
  await repo.install({
    'probe-dep': repo.tarball.probe1,
    'scripted-dep': repo.tarball.scripted,
    'extra-dep': repo.tarball.extra,
  });

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, installing(head));
  assert.deepEqual(seen(result.stderr), {
    probe: '1.0.0',
    built: true,
    extra: false,
    workspace: true,
  });
});

test('a push with a lockfile that was installed before uses that install, and the hook keeps the two installs that it used last', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, inspect);
  const lockfiles = {
    one: { 'probe-dep': repo.tarball.probe1 },
    two: { 'probe-dep': repo.tarball.probe2 },
    three: {
      'probe-dep': repo.tarball.probe1,
      'extra-dep': repo.tarball.extra,
    },
  };
  // Each push has drift: no packages are installed.
  const pushWith = async (
    dependencies: Record<string, string>,
    note: string,
  ) => {
    await repo.install(dependencies);
    await repo.write('notes.txt', `${note}\n`);
    const head = await repo.commit(note);
    await rm(join(repo.root, 'node_modules'), { recursive: true });
    const result = await repo.push('--quiet', 'origin', 'main');
    assert.equal(result.code, 0, result.stderr);
    return { head, stderr: result.stderr };
  };
  await pushWith(lockfiles.one, 'one');
  await pushWith(lockfiles.two, 'two');

  // Act
  const reused = await pushWith(lockfiles.one, 'one again');
  await pushWith(lockfiles.three, 'three');
  const pruned = await pushWith(lockfiles.two, 'two again');

  // Assert
  assert.doesNotMatch(
    reused.stderr,
    /installing/,
    'The install of lockfile one is used again',
  );
  assert.deepEqual(seen(reused.stderr), {
    probe: '1.0.0',
    built: false,
    extra: false,
    workspace: true,
  });
  assert.match(
    pruned.stderr,
    installing(pruned.head),
    'Lockfile two was used least recently, so its install was deleted',
  );
  // The state folder is documented, and the pruning has no other output.
  assert.equal(
    (await readdir(join(repo.root, '.git/git-hooks/installs'))).length,
    2,
  );
});

test('a stray file in the installs folder, such as the .DS_Store of macOS, stays in place, and the prune still deletes an expired install (#4747)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, inspect);
  const installs = join(repo.root, '.git/git-hooks/installs');
  const pushWith = async (
    dependencies: Record<string, string>,
    note: string,
  ) => {
    await repo.install(dependencies);
    await repo.write('notes.txt', `${note}\n`);
    await repo.commit(note);
    await rm(join(repo.root, 'node_modules'), { recursive: true });
    return repo.push('--quiet', 'origin', 'main');
  };
  const first = await pushWith({ 'probe-dep': repo.tarball.probe1 }, 'one');
  assert.equal(first.code, 0, first.stderr);
  await writeFile(join(installs, '.DS_Store'), '');
  // An install that never finished has no marker, so the prune deletes it.
  await mkdir(join(installs, 'unfinished'));

  // Act
  const result = await pushWith({ 'probe-dep': repo.tarball.probe2 }, 'two');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.ok(existsSync(join(installs, '.DS_Store')));
  assert.ok(!existsSync(join(installs, 'unfinished')));
});

// Starts a push of main and waits until its hook writes `<repo>/../gate.started`.
async function pushToGate(
  repo: Awaited<ReturnType<typeof repository>>,
  signal: AbortSignal,
) {
  await using resources = new AsyncDisposableStack();
  const push = resources.use(
    await new Command(
      'git',
      ['-c', 'core.hooksPath=.husky', 'push', '--quiet', 'origin', 'main'],
      { env: repo.environment, clock: globalThis, cwd: repo.root },
    ).start({ stdin: 'ignore', stdout: 'ignore', signal }),
  );
  await waitFor(
    () => {
      assert.ok(
        existsSync(join(repo.top, 'gate.started')),
        `The push did not reach its gate:\n${push.stderrTail()}`,
      );
    },
    { signal, interval: 100 },
  );
  resources.move();
  return push;
}

test('a push holds a lease on the install that it builds on while its hook runs, and leaves no lease after the hook ends', async (t) => {
  // Arrange: the push has drift, as no packages are installed.
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, gatedInspect);
  await repo.install({ 'probe-dep': repo.tarball.probe1 });
  await repo.commit('one');
  await rm(join(repo.root, 'node_modules'), { recursive: true });
  const installs = join(repo.root, '.git/git-hooks/installs');
  const gate = join(repo.top, 'gate');
  await using push = await pushToGate(repo, t.signal);
  const [install, ...others] = await readdir(installs);
  assert.deepEqual(others, [], 'The push made one install');
  if (install === undefined) throw new Error('The push made no install');
  const leases = join(installs, install, 'leases');
  const duringHook = await readdir(leases);

  // Act
  await writeFile(`${gate}.release`, 'go');
  const code = (await push.ended).exitCode;

  // Assert
  assert.equal(code, 0, push.stderrTail());
  assert.equal(duringHook.length, 1, 'The hook must hold one lease');
  assert.deepEqual(
    await readdir(leases),
    [],
    'The end of the hook must delete the lease file of its snapshot',
  );
});

// A pre-push step that opens the snapshot of the head with packages, writes
// `<repo>/../gate.started`, waits for a write to `<repo>/../gate.release`,
// and then reads the version of probe-dep from the node_modules of the
// snapshot.
const gatedInspect = `import { once } from 'node:events';
import { readFileSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Gated extends Step<Push> {
  readonly name = 'inspect';
  async run(push: Push) {
    const [update] = push.updates;
    if (update === undefined || update.kind === 'delete') return this.fail('no head');
    const snapshot = await push.snapshot(update.head, { packages: true });
    const gate = join(process.cwd(), '..', 'gate');
    writeFileSync(\`\${gate}.release\`, '');
    const release = watch(\`\${gate}.release\`);
    writeFileSync(\`\${gate}.started\`, '');
    await once(release, 'change');
    release.close();
    const probe = JSON.parse(readFileSync(join(snapshot.folder, 'node_modules/probe-dep/package.json'), 'utf8')).version;
    return this.pass(JSON.stringify({ probe }));
  }
}
await prePush([new Gated()]);
`;

// A pre-commit step that opens the snapshot of the staged tree with packages.
const packagedCommit = `import { type Commit, Step, preCommit } from '@zukhruf/git-hooks';
class Packaged extends Step<Commit> {
  readonly name = 'packaged';
  async run(commit: Commit) {
    await commit.snapshot({ packages: true });
    return this.pass('linked');
  }
}
await preCommit([new Packaged()]);
`;

test('while a push builds on an install, commits that install two other lockfiles and prune the installs leave that install in place, and the build ends on its own packages', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, gatedInspect);
  await installHook(repo.root, 'pre-commit', packagedCommit);
  const installs = join(repo.root, '.git/git-hooks/installs');
  const gate = join(repo.top, 'gate');
  // Each change has drift: no packages are installed.
  const stage = async (dependencies: Record<string, string>, note: string) => {
    await repo.install(dependencies);
    await repo.write('notes.txt', `${note}\n`);
    await repo.git('add', '--all');
    await rm(join(repo.root, 'node_modules'), { recursive: true });
  };
  const commitWithHook = async (note: string) => {
    const result = await hookedGit(
      ['-c', 'core.hooksPath=.husky', 'commit', '--quiet', '-m', note],
      { cwd: repo.root, env: repo.environment },
    );
    assert.equal(result.code, 0, result.stderr);
  };
  await stage({ 'probe-dep': repo.tarball.probe1 }, 'one');
  await repo.git('commit', '--quiet', '--no-verify', '-m', 'one');
  // The commits go to a branch of their own: a commit on main stops the push.
  await repo.git('switch', '--quiet', '--create', 'other');
  await using push = await pushToGate(repo, t.signal);
  const leased = await readdir(installs);

  // Act
  await stage({ 'probe-dep': repo.tarball.probe2 }, 'two');
  await commitWithHook('two');
  await stage(
    { 'probe-dep': repo.tarball.probe1, 'extra-dep': repo.tarball.extra },
    'three',
  );
  await commitWithHook('three');
  const duringBuild = await readdir(installs);
  await writeFile(`${gate}.release`, 'go');
  const code = (await push.ended).exitCode;

  // Assert
  assert.equal(leased.length, 1, 'The push made one install');
  assert.ok(
    duringBuild.includes(leased[0] ?? ''),
    `The install that the build uses must stay while it runs: ${duringBuild.join(', ')}`,
  );
  assert.equal(duringBuild.length, 3, 'The two commits made two more installs');
  assert.equal(code, 0, push.stderrTail());
  assert.match(push.stderrTail(), /^inspect\s+\{"probe":"1\.0\.0"\}$/m);
});

test('an install that fails stops the push with the reason npm gave, and the next push installs that lockfile again', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path, inspect);
  await repo.install({
    'probe-dep': repo.tarball.probe1,
    'scripted-dep': repo.tarball.scripted,
  });
  const head = await repo.commit('first');
  await rm(join(repo.root, 'node_modules'), { recursive: true });
  const tarball = repo.tarball.probe1.slice('file:'.length);
  const content = await readFile(tarball);
  await writeFile(tarball, 'not a tarball');

  // Act
  const failed = await repo.push('--quiet', 'origin', 'main');
  await writeFile(tarball, content);
  const retried = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(failed.code, 0, failed.stderr);
  assert.match(
    failed.stderr,
    /^inspect\s+npm ci --ignore-scripts --no-audit --no-fund failed:$/m,
  );
  assert.match(
    failed.stderr,
    /^ {10}npm error code TAR_BAD_ARCHIVE$/m,
    'The hook must show the reason that npm gave',
  );
  assert.match(failed.stderr, /^✖ push stopped by the pre-push hook$/m);
  assert.equal(retried.code, 0, retried.stderr);
  assert.match(
    retried.stderr,
    installing(head),
    'The install that did not end is not used',
  );
  assert.deepEqual(seen(retried.stderr), {
    probe: '1.0.0',
    built: true,
    extra: false,
    workspace: true,
  });
});

// A repo with shim-dep in the folder `shim`. By default the root depends on it
// (`file:`) and it is not a workspace package, as a repo vendors a fixed copy
// of a package; `links` replaces that with other fields of the root
// package.json. npm links node_modules/shim-dep to the folder.
// carrier-dep, a tarball in the temp folder, depends on shim-dep and reads it
// from its own folder in node_modules, and above-dep, another tarball, reads
// it from carrier-dep. The step requires above-dep in the snapshot of the
// pushed commit, and shows the value that it reads through the link. When a
// test makes the file `<repo>/../gate.release`, the step first writes
// `<repo>/../gate.started` and waits for a write to `gate.release`.
// `vendor(value)` writes the folder with that value.
async function vendored(
  folder: string,
  shim: string,
  links: Readonly<{
    dependencies?: Readonly<Record<string, string>>;
    workspaces?: readonly string[];
  }> = { dependencies: { 'shim-dep': `file:${shim}` } },
) {
  const repo = await markingRepository(
    folder,
    `import { once } from 'node:events';
import { existsSync, watch, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Inspect extends Step<Push> {
  readonly name = 'inspect';
  async run(push: Push) {
    const [update] = push.updates;
    if (update === undefined || update.kind === 'delete') return this.fail('no head');
    const seen = await push.snapshot(update.head, { packages: true }).then(async ({ folder }) => {
      const gate = join(process.cwd(), '..', 'gate');
      if (existsSync(\`\${gate}.release\`)) {
        const release = watch(\`\${gate}.release\`);
        writeFileSync(\`\${gate}.started\`, '');
        await once(release, 'change');
        release.close();
      }
      return createRequire(join(folder, 'index.js'))('above-dep').value;
    }).catch((error: Error) => error);
    if (seen instanceof Error) return this.fail(seen.message.trimEnd());
    return this.pass(JSON.stringify({ value: seen }));
  }
}
await prePush([new Inspect()]);
`,
  );
  const npm = async (cwd: string, ...args: string[]) => {
    const run = await new Command(
      'npm',
      [...args, '--offline', '--no-audit', '--no-fund'],
      { env: repo.environment, clock: globalThis, cwd },
    ).run();
    if (run.exitCode !== 0) throw new ExitError('npm', run);
  };
  const { top, environment } = repo;
  const tarball = {
    carrier: await probeTarball(
      top,
      environment,
      {
        name: 'carrier-dep',
        version: '1.0.0',
        dependencies: { 'shim-dep': '^1.0.0' },
      },
      `exports.value = require('shim-dep').value;\n`,
    ),
    // Its name sorts before carrier-dep, so the lockfile names it first.
    above: await probeTarball(
      top,
      environment,
      {
        name: 'above-dep',
        version: '1.0.0',
        dependencies: { 'carrier-dep': '^1.0.0' },
      },
      `exports.value = require('carrier-dep').value;\n`,
    ),
    leaf1: await probeTarball(top, environment, {
      name: 'leaf-dep',
      version: '1.0.0',
    }),
    leaf2: await probeTarball(top, environment, {
      name: 'leaf-dep',
      version: '2.0.0',
    }),
  };
  // shim-dep needs leaf-dep 2 and the root has leaf-dep 1, so npm installs
  // leaf-dep 2 in the node_modules of shim-dep.
  const vendor = async (value: string) => {
    await repo.write(
      `${shim}/package.json`,
      `${JSON.stringify({
        name: 'shim-dep',
        version: '1.0.0',
        main: 'index.js',
        dependencies: { 'leaf-dep': tarball.leaf2 },
      })}\n`,
    );
    await repo.write(
      `${shim}/index.js`,
      `exports.value = \`${value} \${require('leaf-dep').version}\`;\n`,
    );
  };
  await vendor('first');
  await repo.write('.gitignore', 'node_modules\n');
  await repo.write(
    'package.json',
    `${JSON.stringify({
      name: 'probe',
      private: true,
      ...links,
      dependencies: {
        'above-dep': tarball.above,
        'carrier-dep': tarball.carrier,
        'leaf-dep': tarball.leaf1,
        ...links.dependencies,
      },
    })}\n`,
  );
  await npm(repo.root, 'install', '--ignore-scripts');
  return { ...repo, vendor, npm };
}

test('a package that the pushed lockfile links to a folder outside the workspaces reads that folder of the pushed commit from an install of the lockfile', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'vendor/shim-dep');
  const head = await repo.commit('vendored shim-dep');
  await rm(join(repo.root, 'node_modules'), { recursive: true });

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, installing(head));
  assert.deepEqual(seen(result.stderr), { value: 'first 2.0.0' });
});

test('a push whose installed packages match the lockfile reads a linked folder outside the workspaces from the pushed commit, not from the working tree that a peer edits, and installs nothing (#3434)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'vendor/shim-dep');
  await repo.commit('vendored shim-dep');
  await repo.vendor('peer');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /installing/);
  assert.deepEqual(seen(result.stderr), { value: 'first 2.0.0' });
});

test('a dependency from npm that requires a workspace package reads it from the pushed commit, not from the working tree that a peer edits (#3434)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'packages/shim-dep', {
    workspaces: ['packages/*'],
  });
  await repo.commit('shim-dep is a workspace');
  await repo.vendor('peer');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /installing/);
  assert.deepEqual(seen(result.stderr), { value: 'first 2.0.0' });
});

test('a linked folder that the workspaces exclude with ! is read from the pushed commit, with the packages that npm installed in it (#3434)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'packages/shim-dep', {
    workspaces: ['packages/*', '!packages/shim-dep'],
    dependencies: { 'shim-dep': 'file:packages/shim-dep' },
  });
  await repo.commit('shim-dep is no workspace');
  await repo.vendor('peer');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /installing/);
  assert.deepEqual(seen(result.stderr), { value: 'first 2.0.0' });
});

test('a link inside a dependency that needs a linked folder stays in the snapshot, as the links that npm writes in a nested node_modules/.bin (#3434)', async () => {
  // Arrange: the main file of the installed carrier-dep is a relative link.
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'vendor/shim-dep');
  await repo.commit('vendored shim-dep');
  await repo.vendor('peer');
  const carrier = join(repo.root, 'node_modules/carrier-dep');
  await rename(join(carrier, 'index.js'), join(carrier, 'main.js'));
  await symlink('main.js', join(carrier, 'index.js'));

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /installing/);
  assert.deepEqual(seen(result.stderr), { value: 'first 2.0.0' });
});

test('a dependency that needs a linked folder also reads the packages that a generator wrote into dot folders of node_modules, and the snapshot has no tool state of the install (#3434)', async () => {
  // Arrange: .prisma/client as Prisma writes it, a dot folder that is a
  // package itself, and the state of vite.
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'vendor/shim-dep');
  await repo.commit('vendored shim-dep');
  await repo.vendor('peer');
  const files = {
    '.prisma/client/package.json': '{ "name": "prisma-client-1" }',
    '.prisma/client/index.js': `exports.value = 'client';`,
    '.generated/package.json': '{ "name": ".generated" }',
    '.generated/index.js': `exports.value = 'generated';`,
    '.vite/deps/package.json': '{ "type": "commonjs" }',
    '.vite/deps/index.js': '',
    '.cache/state/package.json': '',
    'above-dep/index.js': `const { existsSync } = require('node:fs');
exports.value = [
  require('carrier-dep').value,
  require('.prisma/client').value,
  require('.generated').value,
  existsSync(\`\${__dirname}/../.vite\`),
  existsSync(\`\${__dirname}/../.cache\`),
].join();`,
  };
  for (const [path, content] of Object.entries(files))
    await repo.write(join('node_modules', path), content);

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /installing/);
  assert.deepEqual(seen(result.stderr), {
    value: 'first 2.0.0,client,generated,false,false',
  });
});

test('a push stops, and names the install strategies that work, when a dependency needs a linked folder and npm installed with install-strategy=linked (#3434)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'vendor/shim-dep');
  await repo.write('.npmrc', 'install-strategy=linked\n');
  await rm(join(repo.root, 'node_modules'), { recursive: true });
  await repo.npm(repo.root, 'install', '--ignore-scripts');
  await repo.commit('install-strategy=linked');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, 'The push must stop');
  assert.match(
    result.stderr,
    /^inspect\s+npm installed node_modules\/above-dep as a link to node_modules\S+ \(install-strategy=linked\); .* only with install-strategy=hoisted or nested$/m,
  );
});

test('a linked folder with a lockfile of its own keeps the packages of that lockfile', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'vendor/shim-dep');
  await repo.npm(
    join(repo.root, 'vendor/shim-dep'),
    'install',
    '--ignore-scripts',
  );
  await repo.commit('shim-dep has a lockfile');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /installing/);
  assert.deepEqual(seen(result.stderr), { value: 'first 2.0.0' });
});

test('a push whose commit lacks a folder that its lockfile links stops, although the working tree has the folder (#3434)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'vendor/shim-dep');
  await repo.write('.gitignore', 'node_modules\nvendor\n');
  await repo.commit('the vendored folder is ignored');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, 'The push must stop');
  assert.match(result.stderr, /^inspect\s+Cannot find module 'shim-dep'$/m);
});

test('while a push builds on an install, a commit that changes a linked folder and uses the same install does not change what the build reads (#3434)', async (t) => {
  // Arrange: no packages are installed, so both hooks use the install.
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'vendor/shim-dep');
  await installHook(repo.root, 'pre-commit', packagedCommit);
  await repo.commit('first');
  await rm(join(repo.root, 'node_modules'), { recursive: true });
  const gate = join(repo.top, 'gate');
  await writeFile(`${gate}.release`, '');
  await using push = await pushToGate(repo, t.signal);

  // Act
  await repo.vendor('second');
  await repo.git('switch', '--quiet', '--create', 'other');
  await repo.git('add', '--all');
  const commit = await hookedGit(
    ['-c', 'core.hooksPath=.husky', 'commit', '--quiet', '-m', 'second'],
    { cwd: repo.root, env: repo.environment },
  );
  await writeFile(`${gate}.release`, 'go');
  const code = (await push.ended).exitCode;

  // Assert
  assert.equal(commit.code, 0, commit.stderr);
  assert.match(commit.stderr, /^packaged\s+linked$/m);
  assert.doesNotMatch(
    commit.stderr,
    /installing/,
    'The commit uses the install of the push',
  );
  assert.equal(code, 0, push.stderrTail());
  assert.deepEqual(seen(push.stderrTail()), { value: 'first 2.0.0' });
});

test('a dependency from npm that requires a workspace package reads the pushed commit through an install that an earlier commit made (#3434)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'packages/shim-dep', {
    workspaces: ['packages/*'],
  });
  await repo.commit('shim-dep first');
  await rm(join(repo.root, 'node_modules'), { recursive: true });
  const first = await repo.push('--quiet', 'origin', 'main');
  assert.equal(first.code, 0, first.stderr);
  await repo.vendor('second');
  await repo.commit('shim-dep second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /installing/, 'The install is used again');
  assert.deepEqual(seen(result.stderr), { value: 'second 2.0.0' });
});

test('a push that changes a linked folder outside the workspaces and keeps the lockfile reads the new folder through the install of the lockfile', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, 'vendor/shim-dep');
  await repo.commit('vendored shim-dep');
  await rm(join(repo.root, 'node_modules'), { recursive: true });
  const first = await repo.push('--quiet', 'origin', 'main');
  assert.equal(first.code, 0, first.stderr);
  await repo.vendor('second');
  await repo.commit('shim-dep second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(
    result.stderr,
    /installing/,
    'The install of the same lockfile is used again',
  );
  assert.deepEqual(seen(result.stderr), { value: 'second 2.0.0' });
});

test('a push that changes a linked folder whose name starts with two dots and keeps the lockfile reads the new folder through the install of the lockfile (#10282)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await vendored(folder.path, '..vendor/shim-dep');
  await repo.commit('vendored shim-dep');
  await rm(join(repo.root, 'node_modules'), { recursive: true });
  const first = await repo.push('--quiet', 'origin', 'main');
  assert.equal(first.code, 0, first.stderr);
  await repo.vendor('second');
  await repo.commit('shim-dep second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(seen(result.stderr), { value: 'second 2.0.0' });
});

test('a push that uses an install again writes nothing outside it for a lockfile that links a folder of a checkout named `tree` beside the repo, when the commit has a folder at the same path (#10282)', async () => {
  // Arrange: the project `a` has a lockfile of its own, which links
  // `../../tree/a/lib`. From the install of `a`, that is a folder of
  // .git/git-hooks. The clone of a snapshot is named `tree` too.
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(
    folder.path,
    `import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Linked extends Step<Push> {
  readonly name = 'linked';
  async run(push: Push) {
    const [update] = push.updates;
    if (update === undefined || update.kind === 'delete') return this.fail('no head');
    await push.snapshot(update.head, { packages: true });
    return this.pass('linked');
  }
}
await prePush([new Linked()]);
`,
  );
  const lib = `${JSON.stringify({ name: 'lib', version: '1.0.0' })}\n`;
  const sibling = join(repo.top, 'tree/a/lib');
  await mkdir(sibling, { recursive: true });
  await writeFile(join(sibling, 'package.json'), lib);
  await repo.write('.gitignore', 'node_modules\n');
  await repo.write('a/lib/package.json', lib);
  await repo.write(
    'a/package.json',
    `${JSON.stringify({
      name: 'a',
      private: true,
      dependencies: { lib: 'file:../../tree/a/lib' },
    })}\n`,
  );
  for (const project of ['.', 'a']) {
    const lock = await new Command(
      'npm',
      [
        'install',
        '--package-lock-only',
        '--offline',
        '--no-audit',
        '--no-fund',
      ],
      {
        env: repo.environment,
        clock: globalThis,
        cwd: join(repo.root, project),
      },
    ).run();
    if (lock.exitCode !== 0) throw new ExitError('npm install', lock);
  }
  assert.match(
    await readFile(join(repo.root, 'a/package-lock.json'), 'utf8'),
    /"resolved": "\.\.\/\.\.\/tree\/a\/lib"/,
  );
  await repo.commit('a links a sibling checkout');
  const first = await repo.push('--quiet', 'origin', 'main');
  assert.equal(first.code, 0, first.stderr);
  await repo.write('notes.txt', 'notes\n');
  await repo.commit('notes');

  // Act
  const reused = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(reused.code, 0, reused.stderr);
  assert.doesNotMatch(reused.stderr, /installing/, 'The install is used again');
  assert.ok(
    !existsSync(join(repo.root, '.git/git-hooks/tree')),
    'The hook must not copy `a/lib` out of the install',
  );
});

test('a pushed lockfile that names a workspace that .gitignore names, so the commit does not have it, installs, and the next push uses that install again (#4193)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(
    folder.path,
    `import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Inspect extends Step<Push> {
  readonly name = 'inspect';
  async run(push: Push) {
    const [update] = push.updates;
    if (update === undefined || update.kind === 'delete') return this.fail('no head');
    const seen = await push.snapshot(update.head, { packages: true }).then(async ({ folder }) => ({
      workspace: realpathSync(join(folder, 'node_modules/@probe/ws')) === join(folder, 'packages/ws'),
      ignored: existsSync(join(folder, '.evals')),
    })).catch((error: Error) => error);
    if (seen instanceof Error) return this.fail(seen.message.trimEnd());
    return this.pass(JSON.stringify(seen));
  }
}
await prePush([new Inspect()]);
`,
  );
  await repo.write('.gitignore', 'node_modules\n.evals\n');
  await repo.write(
    'package.json',
    `${JSON.stringify({ name: 'probe', private: true, workspaces: ['packages/*', '.evals'] })}\n`,
  );
  await repo.write(
    'packages/ws/package.json',
    `${JSON.stringify({ name: '@probe/ws', version: '0.0.0' })}\n`,
  );
  // A workspace of this working tree only, which the lockfile records.
  await repo.write(
    '.evals/package.json',
    `${JSON.stringify({ name: '@probe/evals', version: '0.0.0' })}\n`,
  );
  const install = await new Command(
    'npm',
    ['install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'],
    { env: repo.environment, clock: globalThis, cwd: repo.root },
  ).run();
  if (install.exitCode !== 0) throw new ExitError('npm install', install);
  assert.match(
    await readFile(join(repo.root, 'package-lock.json'), 'utf8'),
    /"resolved": "\.evals"/,
  );
  const head = await repo.commit('a workspace that .gitignore names');
  await rm(join(repo.root, 'node_modules'), { recursive: true });

  // Act
  const installed = await repo.push('--quiet', 'origin', 'main');
  await repo.write('notes.txt', 'notes\n');
  await repo.commit('notes');
  const reused = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(installed.code, 0, installed.stderr);
  assert.match(installed.stderr, installing(head));
  assert.deepEqual(seen(installed.stderr), { workspace: true, ignored: false });
  assert.equal(reused.code, 0, reused.stderr);
  assert.doesNotMatch(reused.stderr, /installing/, 'The install is used again');
  assert.deepEqual(seen(reused.stderr), { workspace: true, ignored: false });
});
