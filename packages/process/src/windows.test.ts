import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Command } from './index.ts';
import { moduleArgs } from './testing/node.ts';
import {
  Processes,
  pidsOf,
  programPath,
  writtenSoFar,
} from './testing/processes.ts';

const sleep = await programPath('sleep');

/** Ends the program alone, as the real one ends a program with no children. */
const KILLS = 'kill -KILL "$2"';
const DOES_NOTHING = ':';

/**
 * Stand-ins for what Windows has, so these tests show which path a start takes
 * and with which arguments, not what Windows then does. `bin` holds node.exe,
 * tool.cmd and store.exe, a sh that this user may start but not read, as an app
 * of the Microsoft Store. `calls` gets the arguments of each taskkill, which
 * then runs `taskkill`. cmd.exe prints its arguments, one on each line.
 */
async function windows(taskkill: string) {
  const folder = await new TemporaryFiles().directory('process-');
  const at = (name: string) => join(folder.path, name);
  await mkdir(at('bin'));
  await symlink(process.execPath, at('bin/node.exe'));
  await writeFile(at('bin/tool.cmd'), '');
  await copyFile(await programPath('sh'), at('bin/store.exe'));
  await chmod(at('bin/store.exe'), 0o111);
  await writeFile(at('cmd.exe'), `#!/bin/sh\nprintf '%s\\n' "$@"\n`, {
    mode: 0o755,
  });
  // execa takes the path from SystemRoot, and here it is a name on the PATH.
  await writeFile(
    at('C:\\Windows\\System32\\taskkill.exe'),
    `#!/bin/sh\necho "$@" >> '${at('calls')}'\n${taskkill}\n`,
    { mode: 0o755 },
  );
  return Object.assign(folder, { calls: at('calls'), pids: at('pids') });
}

type Windows = Awaited<ReturnType<typeof windows>>;

/**
 * Runs `body` in a program that sets its platform before it loads the package,
 * and gives the value that it passes to `print`.
 */
async function onWindows(
  { path, pids }: Windows,
  signal: AbortSignal,
  body: string,
): Promise<unknown> {
  const source = `
    import { existsSync, statSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    import { inspect } from 'node:util';
    import { createClock } from ${JSON.stringify(import.meta.resolve('@sinonjs/fake-timers'))};
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { Command, NodeCommand } = await import(${JSON.stringify(import.meta.resolve('./index.ts'))});
    const bin = ${JSON.stringify(join(path, 'bin'))};
    const pids = ${JSON.stringify(pids)};
    const options = { clock: globalThis, env: { PATH: bin, PATHEXT: '.exe:.cmd' }, name: 'the uploader' };
    const written = async (file) => { while (!existsSync(file) || statSync(file).size === 0) await setTimeout(10); };
    const print = (value) => console.log(JSON.stringify(value));
    ${body}`;
  const run = await new Command(process.execPath, moduleArgs(source), {
    clock: globalThis,
    env: {
      ...process.env,
      PATH: [path, process.env['PATH']].join(delimiter),
      SystemRoot: 'C:\\Windows',
      // The search of a command reads only the environment of that command.
      PATHEXT: '.of-this-program',
      // An agent shell sets it, and it hides a search of the current folder.
      NoDefaultCurrentDirectoryInExePath: undefined,
      comspec: join(path, 'cmd.exe'),
    },
  }).run({ signal });
  assert.equal(run.exitCode, 0, run.stderr);
  return JSON.parse(run.stdout);
}

/** Exits at once, and leaves a child that holds its stdout; writes both pids. */
const leavesHolder = (pids: string) =>
  `const child = require('node:child_process').spawn(${JSON.stringify(sleep)}, ['60'], { stdio: ['ignore', 'inherit', 'ignore'] });
   console.log('last line');
   require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + child.pid + '\\n');
   child.unref();`;

test('on Windows, a start gives the ready line, the lines, the bytes of a stream and the exit code', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);

  // Act
  const seen = await onWindows(
    system,
    t.signal,
    `const command = new Command('node', ['-e', "console.log('one'); console.log('two'); process.exitCode = 3"], options);
     const lined = await command.start({ ready: { line: 'one' } });
     const lines = await Array.fromAsync(lined.lines());
     const streamed = await command.start({ stdout: 'stream' });
     const bytes = Buffer.concat(await Array.fromAsync(streamed.stdout)).toString();
     print([lined.readyLine, lines, await lined.ended, bytes, await streamed.exited]);`,
  );

  // Assert
  assert.deepEqual(seen, [
    'one',
    ['one', 'two'],
    { exitCode: 3 },
    'one\ntwo\n',
    { exitCode: 3 },
  ]);
});

test('on Windows, a started program is in the process group of this program: only a child that is not detached ends with a killed parent', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);

  // Act
  const groups = await onWindows(
    system,
    t.signal,
    `import { execFileSync } from 'node:child_process';
     const groupOf = (pid) => execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim();
     const started = await new Command('node', ['-e', 'process.stdin.resume()'], options).start();
     const groups = [groupOf(started.pid), groupOf(process.pid)];
     started.stdin.end();
     await started.ended;
     print(groups);`,
  );

  // Assert
  assert.ok(Array.isArray(groups));
  assert.equal(groups[0], groups[1]);
});

test('on Windows, a run and a start find a program on a Path in any letter case, whose folder is in double quotes', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);

  // Act
  const seen = await onWindows(
    system,
    t.signal,
    `const command = new Command('node', ['-p', '1 + 1'], {
       ...options, env: { Path: '"' + bin + '"', PathExt: '.exe' },
     });
     const { stdout } = await command.run();
     const started = await command.start();
     print([stdout, await Array.fromAsync(started.lines())]);`,
  );

  // Assert
  assert.deepEqual(seen, ['2\n', ['2']]);
});

void test.each(
  [
    { given: 'no PATHEXT', pathExt: {} },
    { given: 'an empty PATHEXT', pathExt: { PATHEXT: '' } },
  ],
  ({ given, pathExt }) =>
    test(`on Windows, a run and a start find an .exe on the PATH of an environment with ${given}`, async (t) => {
      // Arrange
      await using system = await windows(DOES_NOTHING);

      // Act
      const seen = await onWindows(
        system,
        t.signal,
        `const command = new Command('node', ['-p', '1 + 1'], {
           ...options, env: { PATH: bin, ...${JSON.stringify(pathExt)} },
         });
         const { stdout } = await command.run();
         const started = await command.start();
         print([stdout, await Array.fromAsync(started.lines())]);`,
      );

      // Assert
      assert.deepEqual(seen, ['2\n', ['2']]);
    }),
);

void test.each(
  [
    { given: 'a relative path', file: './tool.cmd', cwd: 'bin', PATH: '/gone' },
    {
      given: 'a name in a relative folder of the PATH',
      file: 'tool',
      cwd: '.',
      PATH: 'bin',
    },
  ],
  ({ given, file, cwd, PATH }) =>
    test(`on Windows, a run and a start find ${given} from the folder of the command`, async (t) => {
      // Arrange
      await using system = await windows(DOES_NOTHING);
      const options = {
        cwd: join(system.path, cwd),
        env: { PATH, PATHEXT: '.cmd' },
      };

      // Act
      const seen = await onWindows(
        system,
        t.signal,
        `const command = new Command(${JSON.stringify(file)}, [], { ...options, ...${JSON.stringify(options)} });
         const { stdout } = await command.run();
         const started = await command.start();
         print([stdout.split('\\n').at(-2), (await Array.fromAsync(started.lines())).at(-1)]);`,
      );

      // Assert
      const line = `"${system.path}/bin/tool.cmd"`;
      assert.deepEqual(seen, [line, line]);
    }),
);

test('on Windows, a script whose extension is not in the PATHEXT runs with the interpreter of its shebang from the PATH, not with the one in the folder of the command', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);
  const cwd = join(system.path, 'cwd');
  await mkdir(cwd);
  await writeFile(
    join(system.path, 'bin/tool.js'),
    `#!/usr/bin/env node\nconsole.log('the node of the PATH');\n`,
  );
  await writeFile(
    join(cwd, 'node.exe'),
    `#!/bin/sh\necho 'the node of the folder'\n`,
    { mode: 0o755 },
  );

  // Act
  const seen = await onWindows(
    system,
    t.signal,
    `const command = new Command('tool.js', [], { ...options, cwd: ${JSON.stringify(cwd)} });
     const { stdout } = await command.run();
     const started = await command.start();
     print([stdout, await Array.fromAsync(started.lines())]);`,
  );

  // Assert
  assert.deepEqual(seen, ['the node of the PATH\n', ['the node of the PATH']]);
});

void test.each(
  [
    {
      given: '/usr/bin/env and a name',
      line: '#!/usr/bin/env node',
      flags: [],
    },
    {
      given: '/usr/bin/env -S, a name and a flag',
      line: '#!/usr/bin/env -S node --no-warnings',
      flags: ['--no-warnings'],
    },
    {
      given: 'a path of POSIX and a flag',
      line: '#!/usr/local/bin/node --no-warnings',
      flags: ['--no-warnings'],
    },
    {
      given: '/usr/bin/env after a space, with a line end of Windows',
      line: '#! /usr/bin/env node\r',
      flags: [],
    },
  ],
  ({ given, line, flags }) =>
    test(`on Windows, a run and a start of a script whose shebang is ${given} start the interpreter from the PATH, with the flags, the script and then the arguments`, async (t) => {
      // Arrange
      await using system = await windows(DOES_NOTHING);
      const script = join(system.path, 'bin/tool.js');
      await writeFile(
        script,
        `${line}\nconsole.log(JSON.stringify([process.execArgv, process.argv.slice(1)]));\n`,
      );

      // Act
      const seen = await onWindows(
        system,
        t.signal,
        `const command = new Command('tool.js', ['a b', '--flag'], { ...options, env: { PATH: bin } });
         const { stdout } = await command.run();
         const started = await command.start();
         print([stdout, ...await Array.fromAsync(started.lines())].map((line) => JSON.parse(line)));`,
      );

      // Assert
      const got = [flags, [script, 'a b', '--flag']];
      assert.deepEqual(seen, [got, got]);
    }),
);

void test.each(
  [
    { line: 'env node', program: 'bin/node.exe', flags: [] },
    {
      line: '/usr/bin/env node --no-warnings',
      program: 'bin/node.exe',
      flags: ['--no-warnings'],
    },
    {
      line: '/usr/bin/env C:\\tools\\node.exe',
      program: 'C:\\tools\\node.exe',
      flags: [],
    },
    {
      // A first line of 145 bytes: execa reads 150.
      line: `${'/a-folder-of-20-bytes'.repeat(6)}/of-13-bytes/node`,
      program: 'bin/node.exe',
      flags: [],
    },
    { line: 'node', program: 'bin/node.exe', flags: [] },
    {
      line: 'node --no-warnings',
      program: 'bin/node.exe',
      flags: ['--no-warnings'],
    },
    { line: 'my node', program: 'bin/my node.exe', flags: [] },
    { line: 'C:\\tools\\node.exe', program: 'C:\\tools\\node.exe', flags: [] },
    {
      line: 'C:\\tools\\node.exe --no-warnings',
      program: 'C:\\tools\\node.exe',
      flags: ['--no-warnings'],
    },
    { line: 'C:/tools/node.exe', program: 'C:/tools/node.exe', flags: [] },
    {
      line: 'C:\\Program Files\\node.exe',
      program: 'C:\\Program Files\\node.exe',
      flags: [],
    },
    {
      line: 'C:\\Program Files\\node.exe --no-warnings',
      program: 'C:\\Program Files\\node.exe',
      flags: ['--no-warnings'],
    },
    {
      line: 'C:\\Program Files (x86)\\node.exe',
      program: 'C:\\Program Files (x86)\\node.exe',
      flags: [],
    },
    {
      line: '"C:\\Program Files\\node.exe"',
      program: 'C:\\Program Files\\node.exe',
      flags: [],
    },
    {
      line: '"C:\\Program Files\\node.exe" --no-warnings',
      program: 'C:\\Program Files\\node.exe',
      flags: ['--no-warnings'],
    },
  ],
  ({ line, program, flags }) =>
    test(`on Windows, a run and a start of a script whose first line is #!${line} start ${program} with ${flags.length} flags`, async (t) => {
      // Arrange
      await using system = await windows(DOES_NOTHING);
      await mkdir(join(system.path, 'C:/tools'), { recursive: true });
      for (const other of [
        'bin/my node.exe',
        'C:/tools/node.exe',
        'C:\\tools\\node.exe',
        'C:\\Program.exe',
        'C:\\Program Files\\node.exe',
        'C:\\Program Files (x86)\\node.exe',
      ])
        await symlink(process.execPath, join(system.path, other));
      await writeFile(
        join(system.path, 'bin/tool.js'),
        `#!${line}\nconsole.log(JSON.stringify([process.argv0, process.execArgv]));\n`,
      );

      // Act
      const seen = await onWindows(
        system,
        t.signal,
        `const command = new Command('tool.js', [], { ...options, cwd: ${JSON.stringify(system.path)} });
         const { stdout } = await command.run();
         const started = await command.start();
         print([stdout, ...await Array.fromAsync(started.lines())].map((line) => JSON.parse(line)));`,
      );

      // Assert
      const got = [join(system.path, program), flags];
      assert.deepEqual(seen, [got, got]);
    }),
);

void test.each(
  [
    {
      given: 'an option of env',
      line: '/usr/bin/env -i node',
      why: 'gives env an option or a variable, which a start on Windows does not read',
    },
    {
      given: 'an option of env after -S',
      line: '/usr/bin/env -S --unset=secret node',
      why: 'gives env an option or a variable, which a start on Windows does not read',
    },
    {
      given: 'a -S with no space after it',
      line: '/usr/bin/env -Ssecret',
      why: 'gives env an option or a variable, which a start on Windows does not read',
    },
    {
      given: 'a variable for env',
      line: '/usr/bin/env API_TOKEN=secret node',
      why: 'gives env an option or a variable, which a start on Windows does not read',
    },
    {
      given: 'a variable for env after -S',
      line: '/usr/bin/env -S API_TOKEN=secret node',
      why: 'gives env an option or a variable, which a start on Windows does not read',
    },
    ...[
      '-S node --title="secret b"',
      "-S node --title='secret'",
      '-S node --title=${secret}',
      '-S node --title=secret\\_b',
      '-S node #secret',
      '-S "node" --title=secret',
      'node --title="secret b"',
    ].map((words) => ({
      given: `the words ${words} for env`,
      line: `/usr/bin/env ${words}`,
      why: 'holds a quote, a backslash, a $ or a # in an argument, which a start on Windows does not read',
    })),
    {
      given: 'a null byte',
      line: '/usr/bin/env node --title=secret\0b',
      why: 'holds a null byte',
    },
    ...['/usr/bin/env', '/', '/usr/bin/.', '..'].map((line) => ({
      given: `${line} and no program`,
      line,
      why: 'names no program',
    })),
  ],
  ({ given, line, why }) =>
    test(`on Windows, a script whose first line has ${JSON.stringify(given)} rejects a run and a start with a ProgramNotExecutableError that prints no value`, async (t) => {
      // Arrange
      await using system = await windows(DOES_NOTHING);
      const script = join(system.path, 'bin/tool.js');
      await writeFile(script, `#!${line}\n`);
      // What a name of no letters gives with an extension of the PATHEXT.
      await symlink(process.execPath, join(system.path, 'bin.exe'));

      // Act
      const errors = await onWindows(
        system,
        t.signal,
        `const command = new Command('tool.js', [], options);
         const ends = await Promise.allSettled([command.run(), command.start()]);
         print(ends.map(({ reason }) => [reason?.name, reason?.path, reason?.cause?.code, reason?.message, inspect(reason).includes('secret')]));`,
      );

      // Assert
      const expected = [
        'ProgramNotExecutableError',
        script,
        'ENOEXEC',
        `the uploader could not start: the first line of ${script} ${why}. Name the program alone there, such as #!/usr/bin/env node, or start that program with the script as an argument.`,
        false,
      ];
      assert.deepEqual(errors, [expected, expected]);
    }),
);

test('on Windows, an error of the read of the first line that is not about its permission rejects a run and a start with a SpawnRefusedError', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);

  // Act
  const errors = await onWindows(
    system,
    t.signal,
    `import files from 'node:fs/promises';
     import { syncBuiltinESMExports } from 'node:module';
     files.open = async () => { throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); };
     syncBuiltinESMExports();
     const command = new Command('node', ['-p', '1'], options);
     const ends = await Promise.allSettled([command.run(), command.start()]);
     print(ends.map(({ reason }) => [reason?.name, reason?.cause?.code]));`,
  );

  // Assert
  const expected = ['SpawnRefusedError', 'EMFILE'];
  assert.deepEqual(errors, [expected, expected]);
});

void test.each(
  [
    {
      given: 'on no PATH of its environment, but on the PATH of this program',
      line: '#!/usr/bin/env node',
      env: {},
      why: () =>
        'node to run it, and its environment has no PATH to find node on. Give it a PATH, or the path of the file.',
    },
    {
      given: 'only in the folder of the command',
      line: '#!/usr/bin/env node',
      env: { PATH: '/gone' },
      why: () =>
        'node to run it, and node is not on the PATH. Install it, or add its folder to the PATH.',
    },
    {
      given: 'the last part of a path of POSIX, and not on the PATH',
      line: '#!/bin/sh',
      env: { PATH: '/gone' },
      why: () =>
        'sh to run it, and sh is not on the PATH. Install it, or add its folder to the PATH.',
    },
    {
      given: 'a path of Windows with no file',
      line: '#!C:\\Python\\python.exe',
      env: { PATH: '/gone' },
      why: (cwd: string) =>
        `C:\\Python\\python.exe to run it, and there is no program ${cwd}/C:\\Python\\python.exe. Install it, or correct the path.`,
    },
    {
      given: 'a path of Windows that holds a space and has no file',
      line: '#!C:\\Gone Files\\python.exe --token=secret',
      env: { PATH: '/gone' },
      why: () =>
        'a program whose path begins with C:\\Gone to run it, and there is no such program. Install it, or correct the path.',
    },
  ],
  ({ given, line, env, why }) =>
    test(`on Windows, a script whose interpreter is ${given} rejects a run and a start with a ProgramNotFoundError that names both and no argument`, async (t) => {
      // Arrange
      await using system = await windows(DOES_NOTHING);
      await symlink(process.execPath, join(system.path, 'node.exe'));
      const cwd = join(system.path, 'bin');
      const file = join(cwd, 'tool.js');
      await writeFile(file, `${line}\n`);

      // Act
      const errors = await onWindows(
        system,
        t.signal,
        `const command = new Command(${JSON.stringify(file)}, ['--token=secret'], { ...options, ...${JSON.stringify({ cwd, env })} });
         const ends = await Promise.allSettled([command.run(), command.start()]);
         print(ends.map(({ reason }) => [reason?.name, reason?.file, reason?.cause?.code, reason?.message, inspect(reason).includes('secret')]));`,
      );

      // Assert
      const expected = [
        'ProgramNotFoundError',
        file,
        'ENOENT',
        `the uploader could not start: the first line of ${file} names ${why(cwd)}`,
        false,
      ];
      assert.deepEqual(errors, [expected, expected]);
    }),
);

test('on Windows, a script whose interpreter is a script too rejects a run and a start with a ProgramNotExecutableError', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);
  const bin = join(system.path, 'bin');
  await writeFile(join(bin, 'tool.js'), '#!/usr/bin/env runner.js\n');
  await writeFile(join(bin, 'runner.js'), '#!/usr/bin/env node\n');

  // Act
  const errors = await onWindows(
    system,
    t.signal,
    `const command = new Command('tool.js', [], options);
     const ends = await Promise.allSettled([command.run(), command.start()]);
     print(ends.map(({ reason }) => [reason?.name, reason?.path, reason?.cause?.code, reason?.message]));`,
  );

  // Assert
  const expected = [
    'ProgramNotExecutableError',
    `${bin}/runner.js`,
    'ENOEXEC',
    `the uploader could not start: the first line of ${bin}/tool.js names ${bin}/runner.js to run it, which is a script too. Name a program there.`,
  ];
  assert.deepEqual(errors, [expected, expected]);
});

test('on Windows, a script starts with an interpreter that this user may start but not read, as an app of the Microsoft Store', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);
  await writeFile(
    join(system.path, 'bin/tool.sh'),
    '#!/usr/bin/env store\necho "ran $1"\n',
  );

  // Act
  const seen = await onWindows(
    system,
    t.signal,
    `const command = new Command('tool.sh', ['a b'], options);
     const { stdout } = await command.run();
     const started = await command.start();
     print([stdout, await Array.fromAsync(started.lines())]);`,
  );

  // Assert
  assert.deepEqual(seen, ['ran a b\n', ['ran a b']]);
});

void test.each(
  [
    {
      given:
        'NoDefaultCurrentDirectoryInExePath and an empty PATH beside the variables of the caller',
      env: { LOG_LEVEL: 'error' },
      added: { NoDefaultCurrentDirectoryInExePath: '1', PATH: '' },
    },
    {
      given: 'the PATH of a caller who names it in any letter case',
      env: { pAtH: '/tools' },
      added: { NoDefaultCurrentDirectoryInExePath: '1' },
    },
    {
      given:
        'the NoDefaultCurrentDirectoryInExePath of a caller who names it in any letter case',
      env: { PATH: '/tools', nodefaultcurrentdirectoryinexepath: '' },
      added: {},
    },
  ],
  ({ given, env, added }) =>
    test(`on Windows, the program of a run and of a start gets ${given}, and no other variable`, async (t) => {
      // Arrange
      await using system = await windows(DOES_NOTHING);

      // Act
      const seen = await onWindows(
        system,
        t.signal,
        `const command = new Command(bin + '/node.exe', ['-p', 'JSON.stringify(process.env)'], { ...options, env: ${JSON.stringify(env)} });
         const { stdout } = await command.run();
         const started = await command.start();
         print([stdout, ...await Array.fromAsync(started.lines())].map((line) => JSON.parse(line)));`,
      );

      // Assert
      const expected = { ...env, ...added };
      assert.deepEqual(seen, [expected, expected]);
    }),
);

test('on Windows, a stop runs taskkill once, for the tree of the program and by force', async (t) => {
  // Arrange
  await using system = await windows(KILLS);

  // Act
  const pid = await onWindows(
    system,
    t.signal,
    `const started = await new Command('node', ['-e', 'setInterval(() => {}, 1000)'], options).start();
     await started.stop();
     print(started.pid);`,
  );

  // Assert
  assert.equal(await writtenSoFar(system.calls), `/pid ${String(pid)} /T /F\n`);
});

test('on Windows, a signal to the group runs taskkill, and a signal to the program does not', async (t) => {
  // Arrange
  await using system = await windows(KILLS);

  // Act
  const seen = await onWindows(
    system,
    t.signal,
    `const command = new Command('node', ['-e', 'setInterval(() => {}, 1000)'], options);
     const alone = await command.start();
     const tree = await command.start();
     const sent = [alone.signal('SIGTERM'), tree.signal('SIGTERM', { to: 'group' })];
     await Promise.all([alone.ended, tree.ended]);
     const late = tree.signal('SIGTERM', { to: 'group' });
     print({ pid: tree.pid, sent, late });`,
  );

  // Assert
  const pid: unknown = Reflect.get(Object(seen), 'pid');
  assert.deepEqual(seen, { pid, sent: [true, true], late: false });
  assert.equal(await writtenSoFar(system.calls), `/pid ${String(pid)} /T /F\n`);
});

test('on Windows, a SIGWINCH to the group, which Node.js refuses there, does not end the tree', async (t) => {
  // Arrange
  await using system = await windows(KILLS);

  // Act
  await onWindows(
    system,
    t.signal,
    `const started = await new Command('node', ['-e', 'process.stdin.resume()'], options).start();
     started.signal('SIGWINCH', { to: 'group' });
     started.stdin.end();
     print(await started.ended);`,
  );

  // Assert
  assert.equal(await writtenSoFar(system.calls), '');
});

test('on Windows, a stop whose taskkill ends nothing kills the program when the grace has passed on the clock', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);

  // Act
  const seen = await onWindows(
    system,
    t.signal,
    `const clock = createClock();
     const started = await new Command('node', ['-e', 'setInterval(() => {}, 1000)'], { ...options, clock, grace: 3000 }).start();
     const stopped = started.stop();
     const killedAt = await clock.nextAsync();
     print([killedAt, await stopped]);`,
  );

  // Assert
  assert.deepEqual(seen, [3000, { signal: 'SIGKILL' }]);
});

test('on Windows, a stop of a program that has exited waits the grace for a child that holds stdout, runs no taskkill, and keeps the last line', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);

  try {
    // Act
    const seen = await onWindows(
      system,
      t.signal,
      `const clock = createClock();
       const started = await new Command('node', ['-e', ${JSON.stringify(leavesHolder(system.pids))}], { ...options, clock, grace: 3000 }).start();
       await started.exited;
       let settled = false;
       const stopped = started.stop().finally(() => { settled = true; });
       await clock.tickAsync(2999);
       // Real time, in which a stop that did not wait would settle.
       await setTimeout(200);
       const settledBefore = settled;
       await clock.tickAsync(1);
       print([settledBefore, await stopped, await Array.fromAsync(started.lines())]);`,
    );

    // Assert
    assert.deepEqual(seen, [false, { exitCode: 0 }, ['last line']]);
    assert.equal(await writtenSoFar(system.calls), '');
  } finally {
    using _left = new Processes(await pidsOf(system.pids));
  }
});

test('on Windows, an abort of a run runs taskkill for its program, and the run rejects with the reason', async (t) => {
  // Arrange
  await using system = await windows(KILLS);

  // Act
  const reason = await onWindows(
    system,
    t.signal,
    `const abort = new AbortController();
     const source = 'require("node:fs").writeFileSync(' + JSON.stringify(pids) + ', String(process.pid)); setInterval(() => {}, 1000)';
     const run = new Command('node', ['-e', source], options).run({ signal: abort.signal });
     await written(pids);
     abort.abort('enough');
     print(await run.catch((error) => error));`,
  );

  // Assert
  assert.equal(reason, 'enough');
  const [pid] = await pidsOf(system.pids);
  assert.equal(await writtenSoFar(system.calls), `/pid ${String(pid)} /T /F\n`);
});

test('on Windows, an abort of a run rejects with the reason also when the program has exited and its child holds stdout', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);

  try {
    // Act
    const reason = await onWindows(
      system,
      t.signal,
      `import { subscribe } from 'node:diagnostics_channel';
       import { once } from 'node:events';
       const abort = new AbortController();
       const spawned = Promise.withResolvers();
       subscribe('child_process', ({ process }) => spawned.resolve(process));
       const run = new Command('node', ['-e', ${JSON.stringify(leavesHolder(system.pids))}], options).run({ signal: abort.signal });
       await once(await spawned.promise, 'exit');
       abort.abort('enough');
       print(await run.catch((error) => error));`,
    );

    // Assert
    assert.equal(reason, 'enough');
  } finally {
    using _left = new Processes(await pidsOf(system.pids));
  }
});

void test.each(
  [
    {
      given: 'a name that is not on the PATH',
      command: () => ({ file: 'zukhruf-gone' }),
      why: () =>
        'zukhruf-gone is not on the PATH. Install it, or add its folder to the PATH.',
    },
    {
      given: 'a name whose program is only in the folder of the command',
      command: (bin: string) => ({
        file: 'node',
        cwd: bin,
        env: { PATH: '/gone', PATHEXT: '.exe' },
      }),
      why: () =>
        'node is not on the PATH. Install it, or add its folder to the PATH.',
    },
    {
      given:
        'a name whose program has an extension that the PATHEXT leaves out',
      command: (bin: string) => ({
        file: 'node',
        env: { PATH: bin, PATHEXT: '.cmd' },
      }),
      why: () =>
        'node is not on the PATH. Install it, or add its folder to the PATH.',
    },
    {
      given: 'a name and an environment with no PATH',
      command: () => ({ file: 'node', env: {} }),
      why: () =>
        'its environment has no PATH to find node on. Give it a PATH, or the path of the file.',
    },
    {
      given: 'a path with no file',
      command: (bin: string) => ({ file: join(bin, 'gone') }),
      why: (bin: string) =>
        `there is no program ${bin}/gone. Install it, or correct the path.`,
    },
  ],
  ({ given, command, why }) =>
    test(`on Windows, ${given} rejects a run and a start with a ProgramNotFoundError`, async (t) => {
      // Arrange
      await using system = await windows(DOES_NOTHING);
      const bin = join(system.path, 'bin');
      const { file, ...options } = command(bin);

      // Act
      const errors = await onWindows(
        system,
        t.signal,
        `const command = new Command(${JSON.stringify(file)}, ['-e', ''], { ...options, ...${JSON.stringify(options)} });
         const ends = await Promise.allSettled([command.run(), command.start()]);
         print(ends.map(({ reason }) => [reason?.name, reason?.file, reason?.cause?.code, reason?.message]));`,
      );

      // Assert
      const expected = [
        'ProgramNotFoundError',
        file,
        'ENOENT',
        `the uploader could not start: ${why(bin)}`,
      ];
      assert.deepEqual(errors, [expected, expected]);
    }),
);

void test.each(['\n', '\r'], (lineBreak) =>
  test(`on Windows, a ${JSON.stringify(lineBreak)} in an argument of a .cmd file rejects a run and a start with a SpawnRefusedError that names the place and prints no value`, async (t) => {
    // Arrange
    await using system = await windows(DOES_NOTHING);

    // Act
    const errors = await onWindows(
      system,
      t.signal,
      `const command = new Command('tool', ['upload', ${JSON.stringify(`secret${lineBreak}token`)}], options);
       const ends = await Promise.allSettled([command.run(), command.start()]);
       print(ends.map(({ reason }) => [reason?.name, reason?.message, inspect(reason).includes('secret')]));`,
    );

    // Assert
    const expected = [
      'SpawnRefusedError',
      'the uploader could not start: args[1] holds a line break, which cmd.exe reads as the end of the command',
      false,
    ];
    assert.deepEqual(errors, [expected, expected]);
  }),
);

test('on Windows, an .exe gets each argument unchanged, also one with a space, a quote or a line break', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);

  // Act
  const seen = await onWindows(
    system,
    t.signal,
    `const command = new Command('node', ['-p', 'JSON.stringify(process.argv.slice(1))', 'a "b" c', 'line\\nbreak'], options);
     const { stdout } = await command.run();
     const started = await command.start();
     print([stdout, ...await Array.fromAsync(started.lines())].map((line) => JSON.parse(line)));`,
  );

  // Assert
  const args = ['a "b" c', 'line\nbreak'];
  assert.deepEqual(seen, [args, args]);
});

test('on Windows, a .cmd file runs through cmd.exe, with its path and each argument quoted for it', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);

  // Act
  const seen = await onWindows(
    system,
    t.signal,
    `const command = new Command('tool', ['a b', 'say "hi"', '50%', 'x&y'], options);
     const { stdout } = await command.run();
     const started = await command.start();
     print([stdout.split('\\n').at(-2), (await Array.fromAsync(started.lines())).at(-1)]);`,
  );

  // Assert
  const line = `"${system.path}/bin/tool.cmd "a b" "say ""hi""" "50%%cd:~,%" "x&y""`;
  assert.deepEqual(seen, [line, line]);
});

void test.each(
  [
    {
      given: 'a file with no shebang',
      name: 'notes.txt',
      text: 'no shebang\n',
      starts: (bin: string) => `${bin}/notes.txt`,
    },
    {
      given: 'a script whose interpreter is a .cmd file',
      name: 'shim.ts',
      text: '#!/usr/bin/env tool\n',
      starts: (bin: string) => `${bin}/tool.cmd ${bin}/shim.ts`,
    },
    {
      given: 'a script whose first line gives a .cmd file two arguments',
      name: 'shim.ts',
      text: '#!/usr/bin/env -S tool x&calc 100%PATH%\n',
      starts: (bin: string) =>
        `${bin}/tool.cmd "x&calc" "100%%cd:~,%PATH%%cd:~,%" ${bin}/shim.ts`,
    },
  ],
  ({ given, name, text, starts }) =>
    test(`on Windows, ${given} runs through cmd.exe, with each argument quoted for it`, async (t) => {
      // Arrange
      await using system = await windows(DOES_NOTHING);
      const bin = join(system.path, 'bin');
      await writeFile(join(bin, name), text);

      // Act
      const seen = await onWindows(
        system,
        t.signal,
        `const command = new Command(${JSON.stringify(name)}, ['"&calc', '100%PATH%'], options);
         const { stdout } = await command.run();
         const started = await command.start();
         print([stdout.split('\\n').at(-2), (await Array.fromAsync(started.lines())).at(-1)]);`,
      );

      // Assert
      const line = `"${starts(bin)} """&calc" "100%%cd:~,%PATH%%cd:~,%""`;
      assert.deepEqual(seen, [line, line]);
    }),
);

test('on Windows, a line break in an argument of a script whose interpreter is a .cmd file rejects a run and a start with a SpawnRefusedError that counts only the arguments of the caller', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);
  await writeFile(
    join(system.path, 'bin/shim.ts'),
    '#!/usr/bin/env -S tool --flag\n',
  );

  // Act
  const errors = await onWindows(
    system,
    t.signal,
    `const command = new Command('shim.ts', ['upload', 'secret\\ntoken'], options);
     const ends = await Promise.allSettled([command.run(), command.start()]);
     print(ends.map(({ reason }) => [reason?.name, reason?.message, inspect(reason).includes('secret')]));`,
  );

  // Assert
  const expected = [
    'SpawnRefusedError',
    'the uploader could not start: args[1] holds a line break, which cmd.exe reads as the end of the command',
    false,
  ];
  assert.deepEqual(errors, [expected, expected]);
});

test('on Windows, a NodeCommand gets a message and sends one, and a stop once it has exited ends the wait for a child that holds the channel when the grace has passed', async (t) => {
  // Arrange: with no lifeline, the channel is fd 3 of the source.
  await using system = await windows(DOES_NOTHING);
  const source = `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    process.once('message', ({ text }) => {
      const child = spawn(${JSON.stringify(sleep)}, ['60'], { stdio: ['ignore', 'ignore', 'ignore', 3] });
      writeFileSync(${JSON.stringify(system.pids)}, process.pid + '\\n' + child.pid + '\\n');
      process.send({ type: 'answer', text: text + ' back' }, () => process.exit(0));
    });`;

  try {
    // Act
    const seen = await onWindows(
      system,
      t.signal,
      `const clock = createClock();
       process.execPath = bin + '/node.exe';
       const started = await new NodeCommand(${JSON.stringify(source)}, { ...options, clock, grace: 3000 }).start();
       started.send({ type: 'ask', text: 'hello' });
       const answer = await started.next('answer', { signal: AbortSignal.timeout(60_000) });
       await started.process.exited;
       let settled = false;
       const stopped = started.process.stop().finally(() => { settled = true; });
       await clock.tickAsync(2999);
       // Real time, in which a stop that did not wait would settle.
       await setTimeout(200);
       const settledBefore = settled;
       await clock.tickAsync(1);
       print([answer.text, settledBefore, await stopped]);`,
    );

    // Assert
    assert.deepEqual(seen, ['hello back', false, { exitCode: 0 }]);
  } finally {
    using _left = new Processes(await pidsOf(system.pids));
  }
});

test('on Windows, a run of a NodeCommand gets a message and sends one', async (t) => {
  // Arrange
  await using system = await windows(DOES_NOTHING);
  const source = `
    process.once('message', ({ text }) => {
      process.send({ text: text + ' back' }, () => process.disconnect());
    });`;

  // Act
  const seen = await onWindows(
    system,
    t.signal,
    `import { subscribe } from 'node:diagnostics_channel';
     import { once } from 'node:events';
     process.execPath = bin + '/node.exe';
     const spawned = Promise.withResolvers();
     subscribe('child_process', ({ process }) => spawned.resolve(process));
     const run = new NodeCommand(${JSON.stringify(source)}, options).run();
     const child = await spawned.promise;
     const answered = once(child, 'message');
     child.send({ text: 'hello' });
     const [answer] = await answered;
     const { exitCode } = await run;
     print([answer.text, exitCode]);`,
  );

  // Assert
  assert.deepEqual(seen, ['hello back', 0]);
});
