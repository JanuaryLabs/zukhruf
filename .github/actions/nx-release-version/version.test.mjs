// What version.mjs writes into migrations.json, on throwaway repositories that
// use this workspace's node_modules. Run it from the workspace root as
// `node --conditions=@zukhruf/source --test .github/actions/nx-release-version/version.test.mjs`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';

const script = await readFile(
  new URL('./version.mjs', import.meta.url),
  'utf8',
);
const nodeModules = fileURLToPath(
  new URL('../../../node_modules', import.meta.url),
);
const migrationsFile = 'packages/plugin/migrations.json';
const entry = (name) => ({ implementation: `./dist/${name}.js` });
const update = { packages: { hono: { version: '5.0.6' } } };

// A plugin with these migrations and a plain package, released together. No
// release tag exists yet.
async function repository(migrations) {
  const folder = await new TemporaryFiles().directory('release-version-');
  const { path } = folder;
  const env = {
    ...process.env,
    NX_DAEMON: 'false',
    NX_NO_CLOUD: 'true',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GITHUB_OUTPUT: join(path, 'out'),
  };
  const git = (...args) =>
    execFileSync('git', args, { cwd: path, env, encoding: 'utf8' });
  const read = (file) => readFile(join(path, file), 'utf8');
  const commit = async (message, files) => {
    for (const [file, content] of Object.entries(files)) {
      await writeFile(join(path, file), content);
    }
    git('add', '.');
    git('commit', '--quiet', '-m', message);
  };
  // As action.yml runs it.
  const run = async (overrides = {}) => {
    await writeFile(join(path, 'out'), '');
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--input-type=module', '-'],
      {
        cwd: path,
        env: { ...env, ...overrides },
        input: script,
        encoding: 'utf8',
      },
    );
    return { status, log: stdout + stderr, output: await read('out') };
  };

  await mkdir(join(path, 'packages/plugin'), { recursive: true });
  await mkdir(join(path, 'packages/plain'));
  await symlink(nodeModules, join(path, 'node_modules'));
  git('init', '--quiet', '-b', 'main');
  await commit('feat: start', {
    '.gitignore': 'node_modules\n.nx\nout\n',
    'package.json': JSON.stringify({
      name: 'root',
      private: true,
      workspaces: ['packages/*'],
    }),
    'nx.json': JSON.stringify({
      release: {
        projects: ['plugin', 'plain'],
        version: {
          conventionalCommits: true,
          fallbackCurrentVersionResolver: 'disk',
        },
        releaseTag: { pattern: 'release/{version}' },
      },
    }),
    'packages/plugin/package.json': JSON.stringify({
      name: 'plugin',
      version: '1.0.0',
      'nx-migrations': { migrations: './migrations.json' },
    }),
    'packages/plain/package.json': JSON.stringify({
      name: 'plain',
      version: '1.0.0',
    }),
    ...(migrations && { [migrationsFile]: JSON.stringify(migrations) }),
  });

  return {
    path,
    git,
    read,
    commit,
    run,
    migrate: (content) =>
      commit('fix: the migrations', {
        [migrationsFile]: JSON.stringify(content),
      }),
    unrelated: (content) =>
      commit('fix: unrelated', { 'packages/plain/index.js': content }),
    // Releases HEAD as release.yml does: returns the migrations.json that the
    // publish packs, and leaves the checkout as it was pushed.
    release: async (version, tagged = false) => {
      const { status, log, output } = await run();
      assert.equal(status, 0, log);
      assert.equal(output, `version=${version}\ntagged=${tagged}\n`);
      if (!tagged) git('tag', `release/${version}`);
      const packed = await read(migrationsFile);
      git('checkout', '--quiet', '.');
      return packed;
    },
    [Symbol.asyncDispose]: () => folder[Symbol.asyncDispose](),
  };
}

test('each new entry of a release gets its version, and a numbered entry keeps its number', async () => {
  // Arrange
  const ahead = { version: '1.0.9', ...entry('ahead') };
  await using repo = await repository({ generators: { ahead } });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({
    generators: { ahead, a: entry('a'), b: entry('b') },
    packageJsonUpdates: { 'hono-5-0-6': update },
  });

  // Act
  const packed = await repo.release('1.0.1');

  // Assert
  assert.deepEqual(JSON.parse(packed), {
    generators: {
      ahead,
      a: { version: '1.0.1', ...entry('a') },
      b: { version: '1.0.1', ...entry('b') },
    },
    packageJsonUpdates: { 'hono-5-0-6': { version: '1.0.1', ...update } },
  });
});

test('an entry keeps the version of its first release in the later ones', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({
    generators: { a: entry('a') },
    packageJsonUpdates: { 'hono-5-0-6': update },
  });
  const first = await repo.release('1.0.1');
  await repo.unrelated('1');
  await repo.release('1.0.2');
  await repo.unrelated('2');

  // Act
  const packed = await repo.release('1.0.3');

  // Assert
  assert.equal(packed, first);
  assert.equal(JSON.parse(packed).generators.a.version, '1.0.1');
});

test('a second run of a tagged release writes the identical file', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({ generators: { a: entry('a') } });
  await repo.release('1.0.1');
  await repo.migrate({ generators: { a: entry('a'), b: entry('b') } });
  const first = await repo.release('1.0.2');

  // Act
  const second = await repo.release('1.0.2', true);

  // Assert
  assert.equal(second, first);
  assert.equal(JSON.parse(second).generators.b.version, '1.0.2');
});

test('an entry that is removed and added again gets the later version', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({ generators: { a: entry('a') } });
  await repo.release('1.0.1');
  await repo.migrate({ generators: {} });
  await repo.release('1.0.2');
  await repo.migrate({ generators: { a: entry('a') } });
  await repo.release('1.0.3');
  await repo.unrelated('1');

  // Act
  const packed = await repo.release('1.0.4');

  // Assert
  assert.equal(JSON.parse(packed).generators.a.version, '1.0.3');
});

test('a tag from before migrations.json existed holds no entry', async () => {
  // Arrange
  await using repo = await repository();
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({ generators: { a: entry('a') } });
  await repo.release('1.0.1');
  await repo.unrelated('1');

  // Act
  const packed = await repo.release('1.0.2');

  // Assert
  assert.equal(JSON.parse(packed).generators.a.version, '1.0.1');
});

test('the first release of a repository gives its version', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  await repo.migrate({ generators: { a: entry('a') } });

  // Act
  const packed = await repo.release('1.0.1');

  // Assert
  assert.equal(JSON.parse(packed).generators.a.version, '1.0.1');
});

test('a file with no unnumbered entry keeps its bytes, and a project with no nx-migrations gets no file', async () => {
  // Arrange
  const numbered = { generators: { a: { version: '1.0.0', ...entry('a') } } };
  await using repo = await repository(numbered);
  repo.git('tag', 'release/1.0.0');
  await repo.unrelated('1');

  // Act
  const { status, log } = await repo.run();

  // Assert
  assert.equal(status, 0, log);
  assert.equal(await repo.read(migrationsFile), JSON.stringify(numbered));
  assert.equal(
    repo.git('status', '--porcelain'),
    ' M packages/plain/package.json\n M packages/plugin/package.json\n',
  );
});

test('an entry whose version is empty or null gets a version, as Nx drops it like one with none', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({
    generators: {
      a: { version: '', ...entry('a') },
      b: { version: null, ...entry('b') },
    },
  });

  // Act
  const packed = await repo.release('1.0.1');

  // Assert
  const { a, b } = JSON.parse(packed).generators;
  assert.deepEqual([a.version, b.version], ['1.0.1', '1.0.1']);
});

test('an entry with the name of a member of every object gets the version of its own first release', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({ generators: { constructor: entry('constructor') } });

  // Act
  const packed = await repo.release('1.0.1');

  // Assert
  assert.equal(
    Object.getOwnPropertyDescriptor(
      JSON.parse(packed).generators,
      'constructor',
    ).value.version,
    '1.0.1',
  );
});

test('an entry that is no object stops the release and is named', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({ generators: { bad: 'x' } });

  // Act
  const { status, log, output } = await repo.run();

  // Assert
  assert.equal(status, 1);
  assert.equal(output, '');
  assert.match(log, /generators bad is no object/);
});

test('a migrations.json that is not JSON at a tag stops the release', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  await repo.commit('fix: a broken file', {
    [migrationsFile]: '{ "generators":',
  });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({ generators: { a: entry('a') } });

  // Act
  const { status, log, output } = await repo.run();

  // Assert
  assert.equal(status, 1);
  assert.equal(output, '');
  assert.match(log, /no version could be written for generators a/);
  assert.match(
    log,
    /release\/1\.0\.0:packages\/plugin\/migrations\.json is not JSON/,
  );
});

test('a git that cannot read the tagged files stops the release', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({ generators: { a: entry('a') } });
  const git = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
  }).trimEnd();
  await using bin = await new TemporaryFiles().directory('failing-git-');
  await writeFile(
    join(bin.path, 'git'),
    `#!/bin/sh\n[ "$1" = cat-file ] && { echo 'fatal: a bad object' >&2; exit 128; }\nexec '${git}' "$@"\n`,
    { mode: 0o755 },
  );

  // Act
  const { status, log, output } = await repo.run({
    PATH: `${bin.path}${delimiter}${process.env.PATH}`,
  });

  // Assert
  assert.equal(status, 1);
  assert.equal(output, '');
  assert.match(log, /no version could be written for generators a/);
  assert.match(log, /fatal: a bad object/);
});

test('a migrations.json that cannot be written stops the release', async () => {
  // Arrange
  await using repo = await repository({ generators: {} });
  repo.git('tag', 'release/1.0.0');
  await repo.migrate({ generators: { a: entry('a') } });
  await chmod(join(repo.path, migrationsFile), 0o444);

  // Act
  const { status, log, output } = await repo.run();

  // Assert
  assert.equal(status, 1);
  assert.equal(output, '');
  assert.match(log, /no version could be written for generators a/);
  assert.match(log, /EACCES/);
});
