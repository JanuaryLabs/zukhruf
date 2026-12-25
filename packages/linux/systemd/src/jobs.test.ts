import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Jobs } from './jobs.ts';
import { Manager } from './manager.ts';
import {
  DEBIAN,
  DISTRIBUTIONS,
  ROOT,
  RUNNER,
  RUNNER_MANAGER,
  SYSTEM_MANAGER,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`list() gives each job of the queue, cancel() takes the jobs that it names out of the queue, and cancelAll() each one, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    const waits =
      '[Unit]\nAfter=slow.service\n[Service]\nExecStart=sleep infinity\n';
    for (const manager of [SYSTEM_MANAGER, RUNNER_MANAGER])
      await loadUnitFiles(machine, manager, [
        // Its start never ends, and the others wait for it.
        {
          name: 'slow.service',
          text: '[Service]\nType=oneshot\nExecStart=sleep infinity\n',
        },
        { name: 'a.service', text: waits },
        { name: 'b.service', text: waits },
        { name: 'c.service', text: waits },
      ]);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
        import assert from 'node:assert/strict';
        import { Jobs, Manager, ProgramFailedError } from '@zukhruf/systemd';
        const options = { env: process.env, clock: globalThis };
        for (const connection of [['--system'], ['--user', '--machine=runner@.host']]) {
          const manager = new Manager(connection, options);
          const jobs = new Jobs(manager);
          const queue = async () => Object.fromEntries((await jobs.list()).map(({ id, unit }) => [unit.slice(0, -'.service'.length), id]));
          assert.deepEqual(await jobs.list(), []);
          await manager.systemctl(['start', '--no-block', '--', 'slow.service', 'a.service', 'b.service', 'c.service']);
          const { a, b, c, slow } = await queue();
          assert.deepEqual((await jobs.list()).toSorted((one, other) => one.id - other.id), [
            { id: slow, unit: 'slow.service', type: 'start', state: 'running' },
            { id: a, unit: 'a.service', type: 'start', state: 'waiting' },
            { id: b, unit: 'b.service', type: 'start', state: 'waiting' },
            { id: c, unit: 'c.service', type: 'start', state: 'waiting' },
          ].toSorted((one, other) => one.id - other.id));

          await assert.rejects(jobs.cancel([-1]), (error) => {
            assert.ok(error instanceof ProgramFailedError, error);
            assert.match(error.stderr, /Failed to parse job id "-1"/);
            return true;
          });
          await jobs.cancel([a, b]);
          assert.deepEqual(await queue(), { c, slow });

          await assert.rejects(jobs.cancel([a, c]), (error) => {
            assert.ok(error instanceof ProgramFailedError, error);
            assert.match(error.stderr, /Job \\d+ does not exist/);
            return true;
          });
          assert.deepEqual(await queue(), { slow });

          await manager.systemctl(['start', '--no-block', '--', 'a.service', 'b.service']);
          assert.deepEqual(Object.keys(await queue()).sort(), ['a', 'b', 'slow']);
          await jobs.cancelAll();
          assert.deepEqual(await queue(), {});
          await jobs.cancelAll();
        }
      `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`order() gives for each job the ones that it waits for and the ones that wait for it, also for a stop, which goes the other way than a start, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    for (const manager of [SYSTEM_MANAGER, RUNNER_MANAGER])
      await loadUnitFiles(machine, manager, [
        // Its start never ends, and neither does the stop of over.service.
        {
          name: 'slow.service',
          text: '[Service]\nType=oneshot\nExecStart=sleep infinity\n',
        },
        {
          name: 'a.service',
          text: '[Unit]\nAfter=slow.service\n[Service]\nExecStart=sleep infinity\n',
        },
        {
          name: 'b\\x2dc@x:y.service',
          text: '[Unit]\nAfter=slow.service a.service\n[Service]\nExecStart=sleep infinity\n',
        },
        {
          name: 'under.service',
          text: '[Service]\nExecStart=sleep infinity\n',
        },
        {
          name: 'over.service',
          text: '[Unit]\nAfter=under.service\n[Service]\nExecStart=sleep infinity\nExecStop=sleep infinity\nTimeoutStopSec=infinity\n',
        },
      ]);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
        ${WAIT_FOR}
        import assert from 'node:assert/strict';
        import { Jobs, Manager } from '@zukhruf/systemd';
        const options = { env: process.env, clock: globalThis };
        for (const connection of [['--system'], ['--user', '--machine=runner@.host']]) {
          const manager = new Manager(connection, options);
          const jobs = new Jobs(manager);
          const last = 'b\\\\x2dc@x:y.service';
          assert.deepEqual(await jobs.order(), []);
          await manager.systemctl(['start', '--', 'under.service', 'over.service']);
          await manager.systemctl(['start', '--no-block', '--', 'slow.service', 'a.service', last]);
          // One call for each, over.service first: systemctl 259 asks for each unit by itself, and a stop of under.service alone ends at once.
          await manager.systemctl(['stop', '--no-block', '--', 'over.service']);
          await manager.systemctl(['stop', '--no-block', '--', 'under.service']);
          // systemd begins a job some time after it took it into the queue. No job of this queue ends.
          const expected = {
            'slow.service': 'start running',
            'a.service': 'start waiting',
            [last]: 'start waiting',
            'over.service': 'stop running',
            'under.service': 'stop waiting',
          };
          await waitFor(async () => {
            const queue = Object.fromEntries((await jobs.list()).map(({ unit, type, state }) => [unit, type + ' ' + state]));
            assert.deepEqual(queue, expected);
          });

          const order = await jobs.order();

          const byUnit = (one, other) => one.unit.localeCompare(other.unit);
          assert.deepEqual(
            order.map(({ waitsFor, blocks, ...job }) => job).toSorted(byUnit),
            (await jobs.list()).toSorted(byUnit),
          );
          const named = ({ id, unit, type }) => ({ id, unit, type });
          const of = Object.fromEntries(order.map((job) => [job.unit, job]));
          const [slow, a, b, under, over] = ['slow.service', 'a.service', last, 'under.service', 'over.service'].map((unit) => of[unit]);
          for (const [job, state, waitsFor, blocks] of [
            [slow, 'running', [], [a, b]],
            [a, 'waiting', [slow], [b]],
            [b, 'waiting', [slow, a], []],
            [under, 'waiting', [over], []],
            [over, 'running', [], [under]],
          ]) {
            assert.equal(job.state, state, job.unit);
            assert.deepEqual(job.waitsFor.toSorted(byUnit), waitsFor.map(named).toSorted(byUnit), job.unit);
            assert.deepEqual(job.blocks.toSorted(byUnit), blocks.map(named).toSorted(byUnit), job.unit);
          }
        }
      `,
    );
  }),
);

void test('a user cannot cancel the jobs of the system manager', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);

  // Act and assert
  await runProgram(
    machine,
    RUNNER,
    `
      import assert from 'node:assert/strict';
      import { Jobs, Manager, PermissionDeniedError } from '@zukhruf/systemd';
      const jobs = new Jobs(new Manager(['--system'], { env: process.env, clock: globalThis }));
      await assert.rejects(jobs.cancelAll(), PermissionDeniedError);
    `,
  );
});

void test('list() gives the type of a job as systemctl prints it, and a job in a state that the package does not know rejects the list, with no text of its line', async () => {
  // Arrange
  const line = '2 b.service surprise';
  await using folder = await new TemporaryFiles().directory('programs-', {
    files: {
      'known/systemctl': `#!/bin/sh\necho '${line} waiting'\n`,
      'unknown/systemctl': `#!/bin/sh\necho '1 a.service start running'\necho '${line} surprise'\n`,
    },
  });
  const list = async (answers: string) => {
    const PATH = join(folder.path, answers);
    await chmod(join(PATH, 'systemctl'), 0o755);
    return new Jobs(
      new Manager(['--user'], { env: { PATH }, clock: globalThis }),
    ).list();
  };

  // Act
  const [known, unknown] = await Promise.allSettled([
    list('known'),
    list('unknown'),
  ]);

  // Assert
  assert.deepEqual(known, {
    status: 'fulfilled',
    value: [{ id: 2, unit: 'b.service', type: 'surprise', state: 'waiting' }],
  });
  assert.deepEqual(unknown, {
    status: 'rejected',
    reason: new Error(
      'systemctl list-jobs gave line 1, which this package does not know',
    ),
  });
  assert.doesNotMatch(
    inspect(unknown, { depth: Infinity, showHidden: true }),
    /surprise/,
  );
});

void test('cancel() of no job does not compile, because systemctl would cancel each one', () => {
  const jobs = new Jobs(
    new Manager(['--user'], { env: {}, clock: globalThis }),
  );
  // @ts-expect-error `cancel` with no job is `cancelAll()`
  const refused = () => jobs.cancel([]);
  assert.equal(typeof refused, 'function');
});
