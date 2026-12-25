import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, relative } from 'node:path';
import { inspect } from 'node:util';

import { report } from '@zukhruf/errors';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  Command,
  type CommandOptions,
  ProgramNotExecutableError,
  ProgramNotFoundError,
  SpawnRefusedError,
  StartError,
  WorkingDirectoryError,
} from './index.ts';
import { moduleArgs } from './testing/node.ts';

const index = import.meta.resolve('./index.ts');

/** Root may run each file and enter each folder, so the system refuses it nothing. */
const asRoot = process.getuid?.() === 0;

/** A folder with one entry of each kind that a command can name. */
async function programs() {
  const folder = await new TemporaryFiles().directory('process-');
  const at = (name: string) => join(folder.path, name);
  await writeFile(at('good'), '#!/bin/sh\necho ran\n', { mode: 0o755 });
  await writeFile(at('noexec'), '#!/bin/sh\necho ran\n', { mode: 0o644 });
  await mkdir(at('folder'));
  await mkdir(at('closed'));
  await chmod(at('closed'), 0o600);
  await symlink(at('loop'), at('loop'));
  execFileSync('mkfifo', ['-m', '755', at('pipe')]);
  return folder;
}

type Given = Partial<Pick<CommandOptions, 'cwd' | 'env' | 'name'>>;

/** A command of `file` whose argument is a secret. */
const command = (file: string, options: Given) =>
  new Command(file, ['--token=secret'], {
    clock: globalThis,
    env: {},
    ...options,
  });

/** What a run and a start of a command reject with. */
function rejections(failing: Command): Promise<StartError[]> {
  return Promise.all(
    [failing.run(), failing.start()].map((starting) =>
      starting.then(
        () => assert.fail('the process started'),
        (error: unknown) => {
          assert.ok(error instanceof StartError);
          return error;
        },
      ),
    ),
  );
}

/** What a leaf has beside its cause: the file, the path or the folder. */
function ownField(error: StartError) {
  if (error instanceof ProgramNotFoundError) return { file: error.file };
  if (error instanceof ProgramNotExecutableError) return { path: error.path };
  if (error instanceof WorkingDirectoryError) return { cwd: error.cwd };
  return {};
}

/** What a caller reads of a failed start, and what a host prints of it. */
function seen(error: StartError) {
  const code: unknown = Reflect.get(Object(error.cause), 'code');
  const reported = report(error);
  const printed =
    reported.kind === 'operational' ? reported.message : reported.stack;
  return {
    ...ownField(error),
    name: error.name,
    code,
    message: error.message,
    kind: reported.kind,
    // An operational error prints its message alone; a stack holds it.
    printsMessage:
      reported.kind === 'operational'
        ? printed === error.message
        : printed.includes(error.message),
    printsSecret: `${printed}${inspect(error)}`.includes('secret'),
  };
}

void test.each(
  [
    {
      given: 'a name that is not on the PATH',
      start: (folder: string) => ({
        file: 'zukhruf-gone',
        options: { env: { PATH: folder }, name: 'the uploader' },
        code: 'ENOENT',
        message:
          'the uploader could not start: zukhruf-gone is not on the PATH. Install it, or add its folder to the PATH.',
      }),
    },
    {
      given:
        'a name that is not on the PATH, where one folder is a link to itself,',
      start: (folder: string) => ({
        file: 'zukhruf-gone',
        options: {
          env: { PATH: [join(folder, 'loop'), folder].join(delimiter) },
          name: 'the uploader',
        },
        code: 'ENOENT',
        message:
          'the uploader could not start: zukhruf-gone is not on the PATH. Install it, or add its folder to the PATH.',
      }),
    },
    {
      given: 'a name and an environment with no PATH',
      start: () => ({
        file: 'node',
        options: { env: {} },
        code: 'ENOENT',
        message:
          'node could not start: its environment has no PATH to find node on. Give it a PATH, or the path of the file.',
      }),
    },
    {
      given: 'a name and an environment with an empty PATH',
      start: () => ({
        file: 'node',
        options: { env: { PATH: '' } },
        code: 'ENOENT',
        message:
          'node could not start: its environment has no PATH to find node on. Give it a PATH, or the path of the file.',
      }),
    },
    {
      given: 'a path with no file',
      start: (folder: string) => ({
        file: join(folder, 'gone'),
        options: { name: 'the uploader' },
        code: 'ENOENT',
        message: `the uploader could not start: there is no file ${folder}/gone. Install it, or correct the path.`,
      }),
    },
    {
      given: 'a relative path with no file, which the message gives in full',
      start: (folder: string) => ({
        file: './gone',
        options: { cwd: folder },
        code: 'ENOENT',
        message: `./gone could not start: there is no file ${folder}/gone. Install it, or correct the path.`,
      }),
    },
    {
      given: 'a path below a file',
      start: (folder: string) => ({
        file: join(folder, 'good', 'tool'),
        options: { name: 'the uploader' },
        code: 'ENOTDIR',
        message: `the uploader could not start: there is no file ${folder}/good/tool. Install it, or correct the path.`,
      }),
    },
  ],
  ({ given, start }) =>
    test(`${given} rejects with an operational ProgramNotFoundError that has the file`, async () => {
      // Arrange
      await using folder = await programs();
      const { file, options, code, message } = start(folder.path);

      // Act
      const errors = await rejections(command(file, options));

      // Assert
      const expected = {
        name: 'ProgramNotFoundError',
        file,
        code,
        message,
        kind: 'operational',
        printsMessage: true,
        printsSecret: false,
      };
      assert.deepEqual(errors.map(seen), [expected, expected]);
    }),
);

void test.each(
  [
    {
      given: 'a file with no execute permission, by its path',
      entry: 'noexec',
      start: (folder: string) => ({ file: join(folder, 'noexec') }),
      why: (path: string) =>
        `this user may not run ${path}. Make it executable (chmod +x), and let this user open its folders.`,
    },
    {
      given: 'a file with no execute permission, by its name on the PATH',
      entry: 'noexec',
      start: (folder: string) => ({ file: 'noexec', env: { PATH: folder } }),
      why: (path: string) =>
        `this user may not run ${path}. Make it executable (chmod +x), and let this user open its folders.`,
    },
    {
      given:
        'a file with no execute permission, after a link to itself on the PATH,',
      entry: 'noexec',
      start: (folder: string) => ({
        file: 'noexec',
        env: { PATH: [join(folder, 'loop'), folder].join(delimiter) },
      }),
      why: (path: string) =>
        `this user may not run ${path}. Make it executable (chmod +x), and let this user open its folders.`,
    },
    {
      given: 'a file in a folder that is closed to this user',
      entry: 'closed/tool',
      start: (folder: string) => ({ file: join(folder, 'closed/tool') }),
      why: (path: string) =>
        `this user may not run ${path}. Make it executable (chmod +x), and let this user open its folders.`,
    },
    {
      given:
        'a name that is installed nowhere, with a closed folder on the PATH,',
      entry: 'closed/zukhruf-gone',
      start: (folder: string) => ({
        file: 'zukhruf-gone',
        env: { PATH: [join(folder, 'closed'), folder].join(delimiter) },
      }),
      why: (path: string) =>
        `the folder ${dirname(path)} on the PATH is closed to this user, who cannot see whether zukhruf-gone is there. Let this user open the folder and the folders above it, or install zukhruf-gone in another folder of the PATH.`,
    },
    {
      given: 'a folder',
      entry: 'folder',
      start: (folder: string) => ({ file: join(folder, 'folder') }),
      why: (path: string) =>
        `${path} is a folder, not a program. Correct the path.`,
    },
    {
      given: 'a named pipe',
      entry: 'pipe',
      start: (folder: string) => ({ file: join(folder, 'pipe') }),
      why: (path: string) =>
        `${path} is a pipe, a socket or a device, not a program. Correct the path.`,
    },
  ],
  ({ given, entry, start, why }) =>
    test(
      `${given} rejects with an operational ProgramNotExecutableError that has the path`,
      { skip: asRoot && entry.startsWith('closed/') },
      async () => {
        // Arrange
        await using folder = await programs();
        const path = join(folder.path, entry);
        const { file, ...options } = start(folder.path);

        // Act
        const errors = await rejections(
          command(file, {
            ...options,
            name: 'the uploader',
          }),
        );

        // Assert
        const expected = {
          name: 'ProgramNotExecutableError',
          path,
          code: 'EACCES',
          message: `the uploader could not start: ${why(path)}`,
          kind: 'operational',
          printsMessage: true,
          printsSecret: false,
        };
        assert.deepEqual(errors.map(seen), [expected, expected]);
      },
    ),
);

void test.each(
  [
    ['that does not exist, with a program that does', 'gone', '/bin/sh'],
    ['that does not exist, with a relative program', 'gone', './good'],
    ['that does not exist, with a missing program', 'gone', '/gone/tool'],
    ['that is a file, with a program that exists', 'good', '/bin/sh'],
    ['that is a file, with a relative program', 'good', './good'],
    ['that is closed to this user', 'closed', '/bin/sh'],
  ] as const,
  ([given, entry, file]) =>
    test(
      `a cwd ${given}, rejects with an unexpected WorkingDirectoryError that has the cwd`,
      { skip: asRoot && entry === 'closed' },
      async () => {
        // Arrange
        await using folder = await programs();
        const cwd = join(folder.path, entry);

        // Act
        const errors = await rejections(
          command(file, { cwd, name: 'the uploader' }),
        );

        // Assert
        const expected = {
          name: 'WorkingDirectoryError',
          cwd,
          code: { gone: 'ENOENT', good: 'ENOTDIR', closed: 'EACCES' }[entry],
          message: `the uploader could not start: it cannot enter its folder ${cwd}`,
          kind: 'unexpected',
          printsMessage: true,
          printsSecret: false,
        };
        assert.deepEqual(errors.map(seen), [expected, expected]);
      },
    ),
);

test('a relative cwd that does not exist rejects with a WorkingDirectoryError that has the absolute folder', async () => {
  // Arrange
  await using folder = await programs();
  const cwd = join(folder.path, 'gone');
  const failing = command('/bin/sh', {
    cwd: relative(process.cwd(), cwd),
    name: 'the uploader',
  });

  // Act
  const errors = await rejections(failing);

  // Assert
  const expected = {
    name: 'WorkingDirectoryError',
    cwd,
    code: 'ENOENT',
    message: `the uploader could not start: it cannot enter its folder ${cwd}`,
    kind: 'unexpected',
    printsMessage: true,
    printsSecret: false,
  };
  assert.deepEqual(errors.map(seen), [expected, expected]);
});

test('a cwd that does not exist, with a null byte in an argument, rejects with the WorkingDirectoryError', async () => {
  // Arrange
  await using folder = await programs();
  const cwd = join(folder.path, 'gone');
  const failing = new Command('/bin/sh', ['--token=secret\0'], {
    clock: globalThis,
    env: {},
    cwd,
    name: 'the uploader',
  });

  // Act
  const errors = await rejections(failing);

  // Assert
  const expected = {
    name: 'WorkingDirectoryError',
    cwd,
    code: 'ENOENT',
    message: `the uploader could not start: it cannot enter its folder ${cwd}`,
    kind: 'unexpected',
    printsMessage: true,
    printsSecret: false,
  };
  assert.deepEqual(errors.map(seen), [expected, expected]);
});

test('arguments past the limit of the system reject with an unexpected SpawnRefusedError, and no argument prints', async () => {
  // Arrange
  const limit = Number(
    execFileSync('getconf', ['ARG_MAX'], { encoding: 'utf8' }),
  );
  const failing = new Command(
    process.execPath,
    Array.from(
      { length: Math.ceil(limit / 1024) + 1 },
      () => `--token=secret${'x'.repeat(1010)}`,
    ),
    { clock: globalThis, env: {}, name: 'the uploader' },
  );

  // Act
  const errors = await rejections(failing);

  // Assert
  const expected = {
    name: 'SpawnRefusedError',
    code: 'E2BIG',
    message: 'the uploader could not start: spawn E2BIG',
    kind: 'unexpected',
    printsMessage: true,
    printsSecret: false,
  };
  assert.deepEqual(errors.map(seen), [expected, expected]);
});

void test.each(
  [
    {
      given: 'by its path',
      start: (folder: string) => ({ file: join(folder, 'loop') }),
    },
    {
      given: 'by its name on the PATH',
      start: (folder: string) => ({ file: 'loop', env: { PATH: folder } }),
    },
  ],
  ({ given, start }) =>
    test(`a program that is a link to itself, ${given}, rejects with an unexpected SpawnRefusedError`, async () => {
      // Arrange
      await using folder = await programs();
      const { file, ...options } = start(folder.path);

      // Act
      const errors = await rejections(
        command(file, { ...options, name: 'the uploader' }),
      );

      // Assert
      const expected = {
        name: 'SpawnRefusedError',
        code: 'ELOOP',
        message: `the uploader could not start: ELOOP: too many symbolic links encountered, access '${folder.path}/loop'`,
        kind: 'unexpected',
        printsMessage: true,
        printsSecret: false,
      };
      assert.deepEqual(errors.map(seen), [expected, expected]);
    }),
);

void test.each(
  [
    {
      given: 'the file',
      file: '/bin/sh\0',
      args: ['--token=secret'],
      env: {},
      place: 'file',
    },
    {
      given: 'an argument',
      file: '/bin/sh',
      args: ['-c', '--token=secret\0'],
      env: {},
      place: 'args[1]',
    },
    {
      given: 'a value of env',
      file: '/bin/sh',
      args: [],
      env: { TOKEN: 'secret\0' },
      place: 'env["TOKEN"]',
    },
    {
      given: 'the PATH that the program is searched on',
      file: 'tool',
      args: [],
      env: { PATH: '/secret\0' },
      place: 'env["PATH"]',
    },
    {
      given: 'a name of env',
      file: '/bin/sh',
      args: [],
      env: { 'TOK\0EN': 'secret' },
      place: String.raw`env["TOK\u0000EN"]`,
    },
  ],
  ({ given, file, args, env, place }) =>
    test(`a null byte in ${given} rejects with an unexpected SpawnRefusedError that names the place and prints no value`, async () => {
      // Arrange
      const failing = new Command(file, args, {
        clock: globalThis,
        env,
        name: 'the uploader',
      });

      // Act
      const errors = await rejections(failing);

      // Assert
      const expected = {
        name: 'SpawnRefusedError',
        code: 'ERR_INVALID_ARG_VALUE',
        message: `the uploader could not start: ${place} holds a null byte, which no program can receive`,
        kind: 'unexpected',
        printsMessage: true,
        printsSecret: false,
      };
      assert.deepEqual(errors.map(seen), [expected, expected]);
    }),
);

test('on Windows, a null byte in the file, an argument or env rejects a run with a SpawnRefusedError that names the place and prints no value', async () => {
  // Arrange: a program that sets its platform before it loads the package. The
  // null byte is found before a process starts, so no Windows is needed.
  const source = `
    import { inspect } from 'node:util';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { Command } = await import(${JSON.stringify(index)});
    const run = (file, args, env) => new Command(file, args, { clock: globalThis, env, name: 'the uploader' }).run();
    const ends = await Promise.allSettled([
      run('/bin/sh\\0', ['--token=secret'], {}),
      run('/bin/sh', ['--token=secret\\0'], {}),
      run('/bin/sh', [], { TOKEN: 'secret\\0' }),
    ]);
    console.log(JSON.stringify(ends.map(({ reason }) => ({
      name: reason.name,
      message: reason.message,
      printsSecret: inspect(reason).includes('secret'),
    }))));`;
  const program = new Command(process.execPath, moduleArgs(source), {
    clock: globalThis,
    env: process.env,
  });

  // Act
  const run = await program.run();

  // Assert
  assert.equal(run.exitCode, 0, run.stderr);
  assert.deepEqual(
    JSON.parse(run.stdout),
    ['file', 'args[0]', 'env["TOKEN"]'].map((place) => ({
      name: 'SpawnRefusedError',
      message: `the uploader could not start: ${place} holds a null byte, which no program can receive`,
      printsSecret: false,
    })),
  );
});

/** Entries of a PATH that the system cannot resolve. */
const BAD_ENTRIES = [
  ['a link to itself', 'loop'],
  ['a name past the limit of the system', 'x'.repeat(300)],
] as const;

void test.each(BAD_ENTRIES, ([given, entry]) =>
  test(`the search of a program skips ${given} on the PATH and finds the program after it`, async () => {
    // Arrange
    await using folder = await programs();
    const found = command('good', {
      env: { PATH: [join(folder.path, entry), folder.path].join(delimiter) },
    });

    // Act
    const run = await found.run();

    // Assert
    assert.equal(run.stdout, 'ran\n');
  }),
);

void test.each(BAD_ENTRIES, ([given, entry]) =>
  test(`${given} on the PATH of this program stops no start`, async () => {
    // Arrange: a program of its own, because the PATH belongs to the process.
    await using folder = await programs();
    const source = `
      import { Command } from ${JSON.stringify(index)};
      const command = new Command('/bin/sh', ['-c', 'echo ran'], { clock: globalThis, env: {} });
      const { stdout } = await command.run();
      await using started = await command.start({ ready: { line: 'ran' } });
      console.log(JSON.stringify([stdout, started.readyLine]));`;
    const program = new Command(process.execPath, moduleArgs(source), {
      clock: globalThis,
      env: { ...process.env, PATH: join(folder.path, entry) },
    });

    // Act
    const run = await program.run();

    // Assert
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), ['ran\n', 'ran']);
  }),
);

test('a program whose own folder is deleted starts a command that has a cwd', async () => {
  // Arrange: a program of its own, because the folder belongs to the process.
  await using folder = await programs();
  const own = join(folder.path, 'own');
  await mkdir(own);
  const source = `
    import { rmdirSync } from 'node:fs';
    import { Command } from ${JSON.stringify(index)};
    process.chdir(${JSON.stringify(own)});
    rmdirSync(${JSON.stringify(own)});
    const command = new Command('/bin/sh', ['-c', 'echo ran'], { clock: globalThis, env: {}, cwd: '/' });
    const { stdout } = await command.run();
    await using started = await command.start({ ready: { line: 'ran' } });
    console.log(JSON.stringify([stdout, started.readyLine]));`;
  const program = new Command(process.execPath, moduleArgs(source), {
    clock: globalThis,
    env: process.env,
  });

  // Act
  const run = await program.run();

  // Assert
  assert.equal(run.exitCode, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), ['ran\n', 'ran']);
});

void test.each(
  [
    ['this platform', process.platform],
    ['Windows', 'win32'],
  ] as const,
  ([given, platform]) =>
    test(`on ${given}, a program whose own folder is deleted gets a WorkingDirectoryError that says so, for a command with no cwd and for one with a relative cwd`, async () => {
      // Arrange: a program of its own, because the folder and the platform belong to
      // the process. The folder is looked up before a process starts, so no Windows
      // is needed.
      await using folder = await programs();
      const own = join(folder.path, 'own');
      await mkdir(own);
      const source = `
    import { rmdirSync } from 'node:fs';
    Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
    const { Command, StartError, WorkingDirectoryError } = await import(${JSON.stringify(index)});
    process.chdir(${JSON.stringify(own)});
    rmdirSync(${JSON.stringify(own)});
    const options = { clock: globalThis, env: {}, name: 'the uploader' };
    const commands = [
      new Command('/bin/sh', ['-c', 'exit 0'], options),
      new Command('/bin/sh', ['-c', 'exit 0'], { ...options, cwd: 'sub' }),
    ];
    const ends = await Promise.allSettled(commands.flatMap((command) => [command.run(), command.start()]));
    console.log(JSON.stringify(ends.map(({ reason }) => ({
      isLeaf: reason instanceof StartError && reason instanceof WorkingDirectoryError,
      cwd: reason?.cwd,
      code: reason?.cause?.code,
      message: reason?.message,
    }))));`;
      const program = new Command(process.execPath, moduleArgs(source), {
        clock: globalThis,
        env: process.env,
      });

      // Act
      const run = await program.run();

      // Assert
      assert.equal(run.exitCode, 0, run.stderr);
      const expected = (cwd: string) => ({
        isLeaf: true,
        cwd,
        code: 'ENOENT',
        message:
          'the uploader could not start: its folder is looked up from the folder of this program, which is gone or closed to this user',
      });
      assert.deepEqual(JSON.parse(run.stdout), [
        expected('.'),
        expected('.'),
        expected('sub'),
        expected('sub'),
      ]);
    }),
);

test('with no file descriptor left, a start rejects with a SpawnRefusedError whose cause keeps its code and prints no argument', async () => {
  // Arrange: a program with a limit of 128 files opens them all. Its first run
  // loads what a start needs. Node.js gives an EMFILE in the error event of the
  // child process, and that error holds the arguments of the command.
  const source = `
    import { closeSync, openSync } from 'node:fs';
    import { inspect } from 'node:util';
    import { report } from ${JSON.stringify(import.meta.resolve('@zukhruf/errors'))};
    import { Command } from ${JSON.stringify(index)};
    const command = new Command('/bin/sh', ['-c', 'exit 0', '--token=secret'], { clock: globalThis, env: {}, name: 'the uploader' });
    await command.run();
    const opened = [];
    try { for (;;) opened.push(openSync('/dev/null')); } catch {}
    const ends = await Promise.allSettled([command.run(), command.start()]);
    for (const file of opened) closeSync(file);
    console.log(JSON.stringify(ends.map(({ reason }) => ({
      name: reason.name,
      code: reason.cause.code,
      message: reason.message,
      kind: report(reason).kind,
      printsSecret: (inspect(reason) + JSON.stringify(report(reason))).includes('secret'),
    }))));`;
  const program = new Command(
    '/bin/sh',
    [
      '-c',
      'ulimit -n 128; exec "$@"',
      'sh',
      process.execPath,
      ...moduleArgs(source),
    ],
    { clock: globalThis, env: process.env },
  );

  // Act
  const run = await program.run();

  // Assert
  assert.equal(run.exitCode, 0, run.stderr);
  const expected = {
    name: 'SpawnRefusedError',
    code: 'EMFILE',
    message: 'the uploader could not start: spawn /bin/sh EMFILE',
    kind: 'unexpected',
    printsSecret: false,
  };
  assert.deepEqual(JSON.parse(run.stdout), [expected, expected]);
});

/** A class that nobody can construct; any other class is `never`. */
type Abstract<C> = C extends new (...args: never[]) => unknown ? never : C;

test('StartError is a family: nobody constructs it, and its name tells each leaf', () => {
  // Arrange: the compiler checks both. A concrete StartError is no value of
  // `never`, and a function whose switch misses a leaf can end with no return.
  const family: Abstract<typeof StartError> = StartError;
  const field = (error: StartError): string => {
    switch (error.name) {
      case 'ProgramNotFoundError':
        return 'file';
      case 'ProgramNotExecutableError':
        return 'path';
      case 'WorkingDirectoryError':
        return 'cwd';
      case 'SpawnRefusedError':
        return 'cause';
    }
  };

  // Act
  const error = new SpawnRefusedError('git', new Error('spawn E2BIG'));

  // Assert
  assert.ok(error instanceof family);
  assert.equal(field(error), 'cause');
});
