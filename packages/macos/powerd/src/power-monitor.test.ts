import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { StartError } from '@zukhruf/process';

import {
  HelperExitError,
  PowerHelper,
  type PowerState,
  type PowerStateChange,
  type WillSleepEvent,
} from './index.ts';
import { FakePowerHelper } from './testing.ts';

const awake: PowerState = {
  system: 'fullWake',
  source: 'ac',
  thermal: 'nominal',
};

describe('PowerHelper', { concurrency: true }, () => {
  test('a helper that ends before its state rejects the start with its exit code and stderr', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    const path = join(folder.path, 'zukhruf-power-events');
    await writeFile(path, '#!/bin/sh\necho "no connection" >&2\nexit 3\n');
    await chmod(path, 0o755);

    const error = await new PowerHelper(path).start().then(
      () => assert.fail('the start resolved'),
      (error: unknown) => error,
    );

    assert.ok(error instanceof HelperExitError);
    assert.deepEqual(error.end, { exitCode: 3 });
    assert.match(error.stderr, /no connection/);
  });

  test('a path with no helper rejects the start with the ENOENT of the file', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');

    const error = await new PowerHelper(join(folder.path, 'missing'))
      .start()
      .then(
        () => assert.fail('the start resolved'),
        (error: unknown) => error,
      );

    assert.ok(error instanceof StartError);
    assert.ok(Error.isError(error.cause));
    assert.ok('code' in error.cause);
    assert.equal(error.cause.code, 'ENOENT');
  });

  test('the start resolves with the state that the helper wrote first', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    const state: PowerState = {
      system: 'darkWake',
      source: 'battery',
      thermal: 'serious',
    };
    await using fake = new FakePowerHelper(folder.path, state);

    await using power = await new PowerHelper(fake.path).start();

    assert.deepEqual(power.state, state);
  });

  // Ten at once: a stand-in that wrote its state before it could tell of its
  // end hung about 4 of 10 such starts (#9506).
  test('an abort of the start signal ends the helper with no error, also right after its state', async () => {
    const abortedStart = async () => {
      await using folder = await new TemporaryFiles().directory('powerd-');
      await using fake = new FakePowerHelper(folder.path, awake);
      const controller = new AbortController();
      await using power = await new PowerHelper(fake.path).start({
        signal: controller.signal,
      });
      power.on('error', (error) => assert.fail(error));

      controller.abort();

      await fake.exited();
    };

    await Promise.all(Array.from({ length: 10 }, abortedStart));
  });
});

describe('PowerMonitor', { concurrency: true }, () => {
  test('a helper that ends after the start gives an error with its exit code and stderr', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    await using fake = new FakePowerHelper(folder.path, awake);
    await using power = await new PowerHelper(fake.path).start();
    const failed: Promise<unknown[]> = once(power, 'error');

    await fake.exit(4, 'connection lost');

    const [error] = await failed;
    assert.ok(error instanceof HelperExitError);
    assert.deepEqual(error.end, { exitCode: 4 });
    assert.match(error.stderr, /connection lost/);
  });

  test('the disposal ends the helper with no error', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    await using fake = new FakePowerHelper(folder.path, awake);
    const power = await new PowerHelper(fake.path).start();
    power.on('error', (error) => assert.fail(error));

    await power[Symbol.asyncDispose]();

    await fake.exited();
  });

  test('a will-sleep is acknowledged only when every promise given to waitUntil has settled', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    await using fake = new FakePowerHelper(folder.path, awake);
    await using power = await new PowerHelper(fake.path).start();
    const fast = new Latch();
    const slow = Promise.withResolvers<undefined>();
    power.on('willSleep', (sleep) => {
      sleep.waitUntil(fast.wait());
      sleep.waitUntil(slow.promise);
    });
    const order: string[] = [];
    const dispatched = once(power, 'change');

    const acknowledged = fake.sleep().then(() => order.push('acknowledged'));
    await dispatched;
    fast.open();
    // An acknowledgement after the first promise alone is sent in the
    // microtasks that this turn ends with. The fake reads its stdin before it
    // answers the second order on the same socket, so it has been reported
    // by the end of the second round trip.
    await setImmediate();
    await fake.change({ ...awake, system: 'sleep' });
    await fake.change({ ...awake, system: 'sleep' });
    order.push('slow work failed');
    slow.reject(new Error('the work stopped'));
    await acknowledged;

    assert.deepEqual(order, ['slow work failed', 'acknowledged']);
  });

  test('a will-sleep with no work is acknowledged', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    await using fake = new FakePowerHelper(folder.path, awake);
    await using power = await new PowerHelper(fake.path).start();
    power.on('willSleep', () => undefined);

    await fake.sleep();
  });

  test('waitUntil after the willSleep listeners returned throws InvalidStateError', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    await using fake = new FakePowerHelper(folder.path, awake);
    await using power = await new PowerHelper(fake.path).start();
    const event = Promise.withResolvers<WillSleepEvent>();
    power.on('willSleep', (sleep) => event.resolve(sleep));

    await fake.sleep();
    const sleep = await event.promise;

    assert.throws(() => sleep.waitUntil(Promise.resolve()), {
      name: 'InvalidStateError',
    });
  });

  test('a will-sleep from a dark wake puts the state to sleep, and a change follows it', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    const dark: PowerState = { ...awake, system: 'darkWake' };
    await using fake = new FakePowerHelper(folder.path, dark);
    await using power = await new PowerHelper(fake.path).start();
    const seen: string[] = [];
    power.on('willSleep', (sleep) => {
      seen.push(`willSleep from ${sleep.from}, state ${power.state.system}`);
    });
    power.on('change', ({ previous, current }) => {
      seen.push(`change ${previous.system} to ${current.system}`);
    });

    await fake.sleep();

    assert.deepEqual(seen, [
      'willSleep from darkWake, state sleep',
      'change darkWake to sleep',
    ]);
  });

  test('a dark wake and then a full wake each give a change and the state', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    const asleep: PowerState = { ...awake, system: 'sleep' };
    await using fake = new FakePowerHelper(folder.path, asleep);
    await using power = await new PowerHelper(fake.path).start();
    const changes: PowerStateChange[] = [];
    power.on('change', (change) => {
      changes.push(change);
    });

    const darkWake = once(power, 'change');
    await fake.change({ ...awake, system: 'darkWake' });
    await darkWake;
    const inDarkWake = power.state.system;
    const fullWake = once(power, 'change');
    await fake.change(awake);
    await fullWake;

    assert.equal(inDarkWake, 'darkWake');
    assert.deepEqual(power.state, awake);
    assert.deepEqual(
      changes.map(({ previous, current }) => [previous.system, current.system]),
      [
        ['sleep', 'darkWake'],
        ['darkWake', 'fullWake'],
      ],
    );
  });

  void test.each(
    [
      { fact: 'power source', next: { ...awake, source: 'battery' } },
      { fact: 'thermal state', next: { ...awake, thermal: 'critical' } },
    ] satisfies { fact: string; next: PowerState }[],
    ({ fact, next }) =>
      test(`a change of the ${fact} gives a change and the state`, async () => {
        await using folder = await new TemporaryFiles().directory('powerd-');
        await using fake = new FakePowerHelper(folder.path, awake);
        await using power = await new PowerHelper(fake.path).start();
        const changed = once(power, 'change');

        await fake.change(next);

        assert.deepEqual(await changed, [{ previous: awake, current: next }]);
        assert.deepEqual(power.state, next);
      }),
  );
});
