import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { ExitError } from '@zukhruf/process';

import { type Listener, type Platform, ProcessListeners } from './index.ts';

/**
 * Stand-ins for `lsof`, `ss` and `ps`, first on the PATH of the `env` that
 * `ProcessListeners` takes. `ss` prints `output` and exits with `exitCode`.
 * `lsof` does too when it is asked for listening sockets in `-Fpcnt`, else it
 * exits with 3; as macOS lsof, it cuts each command to 9 characters unless it
 * is given `+c 0`. `ps -o pid=,ppid= -p` prints the parent of each pid of
 * `parents` that it is asked for and exits with 1 when one is missing, as
 * procps and macOS ps do, or with `psExitCode`; with `psConnects`, it
 * connects to that port and waits.
 */
async function standIns(
  folder: string,
  input: {
    readonly output: string;
    readonly exitCode?: number;
    readonly parents?: Readonly<Record<number, number>>;
    readonly psExitCode?: number;
    readonly psConnects?: number;
  },
): Promise<Record<string, string | undefined>> {
  const bin = join(folder, 'bin');
  await mkdir(bin);
  const ss = `if (process.argv.slice(2).join(' ') === '-ltnpH') {
  process.stdout.write(${JSON.stringify(input.output)});
  process.exitCode = ${input.exitCode ?? 0};
} else {
  process.exitCode = 3;
}
`;
  const lsof = `const args = process.argv.slice(2);
if (args.includes('-sTCP:LISTEN') && args.includes('-Fpcnt')) {
  const full = args.some((arg, index) => arg === '+c' && args[index + 1] === '0');
  const lines = ${JSON.stringify(input.output)}.split('\\n');
  process.stdout.write(lines.map((line) => (line.startsWith('c') && !full ? line.slice(0, 10) : line)).join('\\n'));
  process.exitCode = ${input.exitCode ?? 0};
} else {
  process.exitCode = 3;
}
`;
  const ps =
    input.psConnects === undefined
      ? `const parents = ${JSON.stringify(input.parents ?? {})};
const asked = process.argv[process.argv.indexOf('-p') + 1].split(',');
const known = asked.filter((pid) => pid in parents);
process.stdout.write(known.map((pid) => \`\${String(pid).padStart(7)} \${String(parents[pid]).padStart(7)}\\n\`).join(''));
process.exitCode = ${input.psExitCode ?? '(known.length === asked.length ? 0 : 1)'};
`
      : `require('node:net').connect(${input.psConnects}, '127.0.0.1');
`;
  for (const [name, script] of [
    ['lsof', lsof],
    ['ss', ss],
    ['ps', ps],
  ] as const) {
    const path = join(bin, name);
    await writeFile(path, `#!${process.execPath}\n${script}`);
    await chmod(path, 0o755);
  }
  return { PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}` };
}

test('a socket that this process listens on is a listener with its address, port and pid', async (t) => {
  // Arrange
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    t.skip('ProcessListeners reads lsof and ss: macOS and Linux only');
    return;
  }
  const platform: Platform = process.platform;
  // ss names a process by its comm, which Node sets to the name of its main thread.
  const program =
    platform === 'linux'
      ? (await readFile('/proc/self/comm', 'utf8')).trim()
      : 'node';
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    const listeners = new ProcessListeners({
      platform,
      clock: globalThis,
      env: process.env,
    });

    // Act
    const found = await listeners.list(
      new Set([program.toLowerCase()]),
      t.signal,
    );

    // Assert
    assert.deepEqual(
      found.filter(({ port }) => port === address.port),
      [
        {
          program,
          address: '127.0.0.1',
          port: address.port,
          pid: process.pid,
        },
      ],
    );
  } finally {
    server.close();
  }
});

void test.each(
  [
    {
      name: 'a socket of a process (ss, captured)',
      output:
        'LISTEN 0      511                                 127.0.0.1:47800 0.0.0.0:* users:(("node-MainThread",pid=3262871,fd=25))\n',
      listeners: [
        {
          program: 'node-MainThread',
          address: '127.0.0.1',
          port: 47800,
          pid: 3262871,
        },
      ],
    },
    {
      name: 'an IPv6 socket (ss, captured)',
      output:
        'LISTEN 0      4096                                    [::1]:4848     [::]:* users:(("agent-browser",pid=2787631,fd=10))\n',
      listeners: [
        {
          program: 'agent-browser',
          address: '[::1]',
          port: 4848,
          pid: 2787631,
        },
      ],
    },
    {
      name: 'a socket of another user, with no process, beside one of a process (ss, captured)',
      output:
        'LISTEN 0      4096                                        *:2586        *:*\n' +
        'LISTEN 0      511                                 127.0.0.1:47800 0.0.0.0:* users:(("llama-server",pid=3262871,fd=25))\n',
      listeners: [
        {
          program: 'llama-server',
          address: '127.0.0.1',
          port: 47800,
          pid: 3262871,
        },
      ],
    },
    {
      name: 'a socket that two processes hold (ss format, not captured)',
      output:
        'LISTEN 0      511                                 127.0.0.1:9931 0.0.0.0:* users:(("llama-server",pid=8124,fd=3),("llama-server",pid=8123,fd=3))\n',
      listeners: [
        {
          program: 'llama-server',
          address: '127.0.0.1',
          port: 9931,
          pid: 8124,
        },
        {
          program: 'llama-server',
          address: '127.0.0.1',
          port: 9931,
          pid: 8123,
        },
      ],
    },
    {
      name: 'a dual-stack wildcard socket (ss format, not captured)',
      output:
        'LISTEN 0      511                                         *:9931            *:* users:(("llama",pid=8123,fd=3))\n',
      listeners: [{ program: 'llama', address: '*', port: 9931, pid: 8123 }],
    },
    {
      name: 'an IPv4 wildcard socket (ss format, not captured)',
      output:
        'LISTEN 0      511                                   0.0.0.0:9931      0.0.0.0:* users:(("llama",pid=8123,fd=3))\n',
      listeners: [
        { program: 'llama', address: '0.0.0.0', port: 9931, pid: 8123 },
      ],
    },
    {
      name: 'an IPv6 wildcard socket (ss format, not captured)',
      output:
        'LISTEN 0      511                                      [::]:9931         [::]:* users:(("llama",pid=8123,fd=3))\n',
      listeners: [{ program: 'llama', address: '[::]', port: 9931, pid: 8123 }],
    },
    {
      name: 'a socket bound to an interface, whose zone is left out (ss format, not captured)',
      output:
        'LISTEN 0      4096                            127.0.0.53%lo:53      0.0.0.0:* users:(("llama",pid=8123,fd=3))\n',
      listeners: [
        { program: 'llama', address: '127.0.0.53', port: 53, pid: 8123 },
      ],
    },
  ] satisfies {
    name: string;
    output: string;
    listeners: Listener[];
  }[],
  ({ name, output, listeners }) =>
    test(`ss -ltnpH: ${name}`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('ss-');
      const env = await standIns(folder.path, { output });

      // Act
      const found = await new ProcessListeners({
        platform: 'linux',
        clock: globalThis,
        env,
      }).list(
        new Set(listeners.map(({ program }) => program.toLowerCase())),
        t.signal,
      );

      // Assert
      assert.deepEqual(found, listeners);
    }),
);

void test.each(
  [
    {
      name: 'a socket of a process',
      output: 'p8123\ncllama-server\nf3\ntIPv4\nn127.0.0.1:9931\n',
      listeners: [
        {
          program: 'llama-server',
          address: '127.0.0.1',
          port: 9931,
          pid: 8123,
        },
      ],
    },
    {
      name: 'two sockets of one process, IPv4 and IPv6',
      output: 'p8123\ncllama\nf3\ntIPv4\nn*:9931\nf4\ntIPv6\nn[::1]:9932\n',
      listeners: [
        { program: 'llama', address: '*', port: 9931, pid: 8123 },
        { program: 'llama', address: '[::1]', port: 9932, pid: 8123 },
      ],
    },
    {
      name: 'an IPv6 wildcard, which lsof prints as *, is [::]',
      output: 'p8123\ncllama\nf3\ntIPv6\nn*:9931\n',
      listeners: [{ program: 'llama', address: '[::]', port: 9931, pid: 8123 }],
    },
    {
      name: 'a program whose name has a space and passes 9 characters, in full by +c 0',
      output: 'p901\ncLM Studio Helper\nf40\ntIPv4\nn127.0.0.1:1234\n',
      listeners: [
        {
          program: 'LM Studio Helper',
          address: '127.0.0.1',
          port: 1234,
          pid: 901,
        },
      ],
    },
  ] satisfies {
    name: string;
    output: string;
    listeners: Listener[];
  }[],
  ({ name, output, listeners }) =>
    test(`lsof -Fpcnt: ${name}`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('lsof-');
      const env = await standIns(folder.path, { output });

      // Act
      const found = await new ProcessListeners({
        platform: 'darwin',
        clock: globalThis,
        env,
      }).list(
        new Set(listeners.map(({ program }) => program.toLowerCase())),
        t.signal,
      );

      // Assert
      assert.deepEqual(found, listeners);
    }),
);

test('a listener of a program that is not asked for is left out', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ss-');
  const env = await standIns(folder.path, {
    output:
      'LISTEN 0 4096 127.0.0.1:11434 0.0.0.0:* users:(("ollama",pid=700,fd=3))\n' +
      'LISTEN 0 4096 127.0.0.1:9931 0.0.0.0:* users:(("llama-server",pid=800,fd=3))\n',
  });

  // Act
  const found = await new ProcessListeners({
    platform: 'linux',
    clock: globalThis,
    env,
  }).list(new Set(['ollama']), t.signal);

  // Assert
  assert.deepEqual(found, [
    { program: 'ollama', address: '127.0.0.1', port: 11434, pid: 700 },
  ]);
});

void test.each(
  [
    {
      platform: 'linux',
      output:
        'LISTEN 0 4096 127.0.0.1:9931 0.0.0.0:* users:(("llama",pid=8123,fd=3))\n' +
        'LISTEN 0 4096 127.0.0.1:43211 0.0.0.0:* users:(("llama-server",pid=8124,fd=3))\n',
    },
    {
      platform: 'darwin',
      output:
        'p8123\ncllama\nf3\nn127.0.0.1:9931\np8124\ncllama-server\nf3\nn127.0.0.1:43211\n',
    },
  ] satisfies { platform: Platform; output: string }[],
  ({ platform, output }) =>
    test(`a child of another listener is left out, as a llama.cpp router's child server (${platform})`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('router-');
      const env = await standIns(folder.path, {
        output,
        parents: { 8123: 1, 8124: 8123 },
      });

      // Act
      const found = await new ProcessListeners({
        platform,
        clock: globalThis,
        env,
      }).list(new Set(['llama', 'llama-server']), t.signal);

      // Assert
      assert.deepEqual(found, [
        { program: 'llama', address: '127.0.0.1', port: 9931, pid: 8123 },
      ]);
    }),
);

test('a listener that ended before ps read its parent stays a listener', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ss-');
  const env = await standIns(folder.path, {
    output:
      'LISTEN 0 4096 127.0.0.1:9931 0.0.0.0:* users:(("llama",pid=8123,fd=3))\n' +
      'LISTEN 0 4096 127.0.0.1:9932 0.0.0.0:* users:(("llama",pid=8125,fd=3))\n',
    parents: { 8123: 1 },
  });

  // Act
  const found = await new ProcessListeners({
    platform: 'linux',
    clock: globalThis,
    env,
  }).list(new Set(['llama']), t.signal);

  // Assert
  assert.deepEqual(found, [
    { program: 'llama', address: '127.0.0.1', port: 9931, pid: 8123 },
    { program: 'llama', address: '127.0.0.1', port: 9932, pid: 8125 },
  ]);
});

test('lsof that matches no socket, with its exit code 1, gives no listener', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('lsof-');
  const env = await standIns(folder.path, { output: '', exitCode: 1 });

  // Act
  const found = await new ProcessListeners({
    platform: 'darwin',
    clock: globalThis,
    env,
  }).list(new Set(['llama']), t.signal);

  // Assert
  assert.deepEqual(found, []);
});

void test.each(
  [
    { name: 'ss', platform: 'linux', input: { output: '', exitCode: 1 } },
    { name: 'lsof', platform: 'darwin', input: { output: '', exitCode: 2 } },
    {
      name: 'ps',
      platform: 'linux',
      input: {
        output:
          'LISTEN 0 4096 127.0.0.1:9931 0.0.0.0:* users:(("llama",pid=8123,fd=3))\n' +
          'LISTEN 0 4096 127.0.0.1:9932 0.0.0.0:* users:(("llama",pid=8125,fd=3))\n',
        psExitCode: 2,
      },
    },
  ] satisfies {
    name: string;
    platform: Platform;
    input: Parameters<typeof standIns>[1];
  }[],
  ({ name, platform, input }) =>
    test(`an exit code that ${name} does not expect rejects with ExitError (${platform})`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('listing-');
      const env = await standIns(folder.path, input);

      // Act
      const listing = new ProcessListeners({
        platform,
        clock: globalThis,
        env,
      }).list(new Set(['llama']), t.signal);

      // Assert
      await assert.rejects(
        listing,
        (error) =>
          error instanceof ExitError &&
          error.end.exitCode === (input.psExitCode ?? input.exitCode),
      );
    }),
);

test('an aborted signal rejects the list with its reason', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ss-');
  const env = await standIns(folder.path, { output: '' });
  const reason = new Error('the caller gave up');
  const controller = new AbortController();
  controller.abort(reason);

  // Act
  const listing = new ProcessListeners({
    platform: 'linux',
    clock: globalThis,
    env,
  }).list(new Set(['llama']), controller.signal);

  // Assert
  await assert.rejects(listing, (error) => error === reason);
});

test('an abort while ps runs rejects the list with its reason', async () => {
  // Arrange
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    await using folder = await new TemporaryFiles().directory('ss-');
    const env = await standIns(folder.path, {
      output:
        'LISTEN 0 4096 127.0.0.1:9931 0.0.0.0:* users:(("llama",pid=8123,fd=3))\n' +
        'LISTEN 0 4096 127.0.0.1:9932 0.0.0.0:* users:(("llama",pid=8125,fd=3))\n',
      psConnects: address.port,
    });
    const reason = new Error('the caller gave up');
    const controller = new AbortController();
    server.once('connection', () => controller.abort(reason));

    // Act
    const listing = new ProcessListeners({
      platform: 'linux',
      clock: globalThis,
      env,
    }).list(new Set(['llama']), controller.signal);

    // Assert
    await assert.rejects(listing, (error) => error === reason);
  } finally {
    server.close();
  }
});
