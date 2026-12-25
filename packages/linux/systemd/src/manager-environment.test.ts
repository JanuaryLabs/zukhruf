import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { ManagerEnvironment } from './manager-environment.ts';
import { Manager } from './manager.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`read() gives each value exactly as set() took it, and unset() takes it back, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
        import assert from 'node:assert/strict';
        import { Manager, ManagerEnvironment, ProgramFailedError } from '@zukhruf/systemd';
        const options = { env: process.env, clock: globalThis };
        const variables = {
          EMPTY: '',
          SPACES: ' a  b ',
          EQUALS: '=a=b=',
          QUOTES: '"a" \\'b\\' \`c\`',
          SHELL_WORDS: '$HOME $(id) %h \\\\ \\\\n *',
          LINES: 'a\\nB=b\\r\\n\\tc\\n',
          CONTROL: '\\x01\\x1b[0m\\x7f',
          UNICODE: 'é العربية 😀 \\u2028',
          PATH: '/opt/bin',
          _1: 'x'.repeat(100_000),
          ['__proto__']: 'p',
        };
        for (const connection of [['--system'], ['--user', '--machine=runner@.host']]) {
          const environment = new ManagerEnvironment(new Manager(connection, options));
          const before = await environment.read();
          await environment.set(variables);
          const after = await environment.read();
          for (const [name, value] of Object.entries(variables))
            assert.ok(after[name] === value, name);
          assert.deepEqual(Object.keys(after).sort(), [...new Set([...Object.keys(before), ...Object.keys(variables)])].sort());
          await environment.set({ EMPTY: 'full' });
          assert.equal((await environment.read()).EMPTY, 'full');
          await environment.unset(['EMPTY', 'NEVER_SET']);
          assert.equal((await environment.read()).EMPTY, undefined);
          await assert.rejects(environment.unset(['--help']), (error) => {
            assert.ok(error instanceof ProgramFailedError, error);
            assert.match(error.stderr, /Invalid environment variable names/);
            return true;
          });
          await environment.unset(Object.keys(variables));
          assert.ok(JSON.stringify(await environment.read()) === JSON.stringify(before), 'the environment before set()');
        }
      `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`an error of set() has the names of the variables and no value, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
        import assert from 'node:assert/strict';
        import { inspect } from 'node:util';
        import * as systemd from '@zukhruf/systemd';
        const options = { env: process.env, clock: globalThis };
        const of = (connection, env) => new systemd.ManagerEnvironment(new systemd.Manager(connection, { ...options, env }));
        const user = of(['--user'], process.env);
        const cases = [
          [user, { GOOD: 'hunter2', 'B-D': 'hunter2' }, systemd.ProgramFailedError],
          [of(['--system'], process.env), { GOOD: 'hunter2', OTHER: 'hunter2' }, systemd.PermissionDeniedError],
          [of(['--user'], { PATH: process.env.PATH }), { GOOD: 'hunter2' }, systemd.ManagerUnavailableError],
        ];
        for (const [environment, variables, type] of cases)
          await assert.rejects(environment.set(variables), (error) => {
            assert.ok(error instanceof type, type.name);
            const { args } = error instanceof systemd.PermissionDeniedError ? error.cause : error;
            assert.deepEqual(args.slice(1), ['--no-ask-password', '--no-pager', 'set-environment', '--', ...Object.keys(variables)]);
            assert.ok(!inspect(error, { depth: Infinity, showHidden: true }).includes('hunter2'), 'a value in the error');
            return true;
          });
        assert.equal((await user.read()).GOOD, undefined);
      `,
    );
  }),
);

const UNREADABLE = [
  { what: 'no JSON', answer: 'TOKEN=hunter2', says: 'no JSON' },
  { what: 'a text', answer: '"hunter2"', says: 'no object of strings' },
  { what: 'null', answer: 'null', says: 'no object of strings' },
  { what: 'a list', answer: '["hunter2"]', says: 'no object of strings' },
  {
    what: 'an object with a value that is no string',
    answer: '{"NOTE":"hunter2","TOKEN":["hunter2"]}',
    says: 'no object of strings',
  },
];

void test.each(UNREADABLE, ({ what, answer, says }) =>
  test(`read() of an answer that is ${what} rejects with an error that has no value of it`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('programs-', {
      files: { systemctl: `#!/bin/sh\necho '${answer}'\n` },
    });
    await chmod(join(folder.path, 'systemctl'), 0o755);
    const environment = new ManagerEnvironment(
      new Manager(['--user'], {
        env: { PATH: folder.path },
        clock: globalThis,
      }),
    );

    // Act
    const read = environment.read();

    // Assert
    await assert.rejects(read, (error) => {
      assert.doesNotMatch(
        inspect(error, { depth: Infinity, showHidden: true }),
        /hunter2/,
      );
      assert.ok(Error.isError(error));
      assert.equal(error.message, `systemctl show-environment gave ${says}`);
      return true;
    });
  }),
);

const MISREAD: {
  what: string;
  call: (environment: ManagerEnvironment) => Promise<void>;
}[] = [
  {
    what: 'set() of a value with a NUL',
    call: (environment) => environment.set({ TOKEN: 'hunter2\0' }),
  },
  {
    what: 'set() of a value with half of a surrogate pair',
    call: (environment) => environment.set({ TOKEN: 'hunter2\ud800' }),
  },
  {
    what: 'set() of a name with a "="',
    call: (environment) => environment.set({ 'TOKEN=hunter2': '' }),
  },
  {
    what: 'set() of a name with a NUL',
    call: (environment) => environment.set({ 'TOKEN\0': 'hunter2' }),
  },
  {
    what: 'unset() of a name with a "="',
    call: (environment) => environment.unset(['OTHER', 'TOKEN=hunter2']),
  },
  {
    what: 'unset() of a name with half of a surrogate pair',
    call: (environment) => environment.unset(['TOKEN\ud800']),
  },
];

void test.each(MISREAD, ({ what, call }) =>
  test(`${what} rejects with a RangeError that has the name and no value`, async () => {
    // Arrange: a call that reaches systemctl rejects with SystemdUnavailableError.
    const environment = new ManagerEnvironment(
      new Manager(['--user'], { env: { PATH: '/nowhere' }, clock: globalThis }),
    );

    // Act
    const refusal = call(environment);

    // Assert
    await assert.rejects(refusal, (error) => {
      assert.ok(error instanceof RangeError);
      assert.match(error.message, /"TOKEN/);
      assert.doesNotMatch(error.message, /hunter2/);
      return true;
    });
  }),
);

void test('unset() of no variable does not compile', () => {
  const environment = new ManagerEnvironment(
    new Manager(['--user'], { env: {}, clock: globalThis }),
  );
  // @ts-expect-error "Too few arguments."
  const refused = () => environment.unset([]);
  assert.equal(typeof refused, 'function');
});
