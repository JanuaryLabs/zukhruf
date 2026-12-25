import assert from 'node:assert/strict';
import {
  mkdtempDisposable,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, test } from '@zukhruf/parameterized-test';

import {
  ChangeWatcher,
  type Check,
  Gauge,
  Group,
  TargetGauge,
} from './index.ts';

const hasCode = (error: unknown, code: string) =>
  Error.isError(error) && 'code' in error && error.code === code;

// The size of a file, which is unavailable when the file is not there. It
// keeps each error that it was asked about.
class FileSize extends TargetGauge<number> {
  readonly #path: string;
  readonly asked: unknown[] = [];
  constructor(path: string) {
    super();
    this.#path = path;
  }
  protected async readTarget() {
    const { size } = await stat(this.#path);
    return size;
  }
  protected unavailable(error: unknown) {
    this.asked.push(error);
    return hasCode(error, 'ENOENT');
  }
}

const watch = (gauge: Gauge) => {
  const checks = new ChangeWatcher([gauge], {
    interval: 1,
    timeout: 5_000,
    clock: globalThis,
  }).watch(new AbortController().signal);
  return {
    next: async () => (await checks.next()).value?.get(gauge),
    [Symbol.asyncDispose]: async () => {
      await checks.return();
    },
  };
};

describe('TargetGauge', () => {
  test('a target that is unavailable at the first check changed, as each gauge that the first check reads, it is unchanged while it stays away, and it changed when it appears', async () => {
    // Arrange
    await using folder = await mkdtempDisposable(join(tmpdir(), 'target-'));
    const path = join(folder.path, 'notes');
    await using checks = watch(new FileSize(path));

    // Act
    const first = await checks.next();
    const stillAway = await checks.next();
    await writeFile(path, 'one');
    const appeared = await checks.next();

    // Assert
    assert.deepEqual(first, { state: 'changed' });
    assert.deepEqual(stillAway, { state: 'unchanged' });
    assert.deepEqual(appeared, { state: 'changed' });
  });

  test('a target that goes away changed, and it changed again when it comes back, also with the value that it had before', async () => {
    // Arrange
    await using folder = await mkdtempDisposable(join(tmpdir(), 'target-'));
    const path = join(folder.path, 'notes');
    await writeFile(path, 'one');
    await using checks = watch(new FileSize(path));
    await checks.next();

    // Act
    await rm(path);
    const away = await checks.next();
    await writeFile(path, 'two');
    const sameSize = await checks.next();
    await rm(path);
    await checks.next();
    await writeFile(path, 'three');
    const otherSize = await checks.next();

    // Assert
    assert.deepEqual(away, { state: 'changed' });
    assert.deepEqual(
      sameSize,
      { state: 'changed' },
      'The file was replaced while it was away, so its consumer must read it again',
    );
    assert.deepEqual(otherSize, { state: 'changed' });
  });

  test('a read that fails for another reason fails the gauge with its own error, and the gauge keeps its last value until the next good read', async () => {
    // Arrange
    await using folder = await mkdtempDisposable(join(tmpdir(), 'target-'));
    const path = join(folder.path, 'notes');
    await writeFile(path, 'one');
    const size = new FileSize(path);
    await using checks = watch(size);
    await checks.next();

    // Act: a link that points to itself is there, but no read can follow it.
    await rm(path);
    await symlink(path, path);
    const failed = await checks.next();
    await rm(path);
    await writeFile(path, 'two');
    const sameSize = await checks.next();
    await writeFile(path, 'three');
    const otherSize = await checks.next();

    // Assert
    const error = failed?.state === 'failed' ? failed.error : undefined;
    assert.ok(hasCode(error, 'ELOOP'), 'The read must fail with its own error');
    assert.equal(
      error,
      size.asked[0],
      'The outcome must carry the error itself, not a copy or a wrapper',
    );
    assert.deepEqual(sameSize, { state: 'unchanged' });
    assert.deepEqual(otherSize, { state: 'changed' });
  });

  test('a read that gives a value does not ask whether the target is unavailable', async () => {
    // Arrange
    await using folder = await mkdtempDisposable(join(tmpdir(), 'target-'));
    const path = join(folder.path, 'notes');
    await writeFile(path, '');
    const size = new FileSize(path);
    await using checks = watch(size);

    // Act
    const outcome = await checks.next();

    // Assert
    assert.deepEqual(outcome, { state: 'changed' });
    assert.deepEqual(size.asked, []);
  });

  test('a target gauge gives the signal of the check to its read, and a read that throws at once that the target is unavailable changed and did not fail', async () => {
    // Arrange
    const missing = new Error('no such store');
    class Synchronous extends TargetGauge<number> {
      readonly signals: AbortSignal[] = [];
      protected readTarget(check: Check): Promise<number> {
        this.signals.push(check.signal);
        throw missing;
      }
      protected unavailable(error: unknown) {
        return error === missing;
      }
    }
    const gauge = new Synchronous();
    const stop = new AbortController();
    const checks = new ChangeWatcher([gauge], {
      interval: 1,
      timeout: 5_000,
      clock: globalThis,
    }).watch(stop.signal);

    // Act
    const { value } = await checks.next();
    const abortedBefore = gauge.signals.map(({ aborted }) => aborted);
    const reason = new Error('the watch stops');
    stop.abort(reason);

    // Assert
    assert.deepEqual(value?.get(gauge), { state: 'changed' });
    assert.deepEqual(abortedBefore, [false]);
    assert.equal(
      gauge.signals[0]?.reason,
      reason,
      'The signal of the read must abort with the watch',
    );
  });

  test('a gauge that reads a target gauge gets undefined while the target is unavailable, and a group with one as a member changed and did not fail', async () => {
    // Arrange
    await using folder = await mkdtempDisposable(join(tmpdir(), 'target-'));
    const path = join(folder.path, 'notes');
    await writeFile(path, 'one');
    const size = new FileSize(path);
    const values: (number | undefined)[] = [];
    class Copied extends Gauge<number | undefined> {
      protected async read(check: Check) {
        const value = await size.value(check);
        values.push(value);
        return value;
      }
    }
    await using checks = watch(new Group([size, new Copied()]));
    await checks.next();

    // Act
    await rm(path);
    const away = await checks.next();

    // Assert
    assert.deepEqual(away, { state: 'changed' });
    assert.deepEqual(values, [3, undefined]);
  });

  test('a target gauge cannot declare undefined as a reading, because undefined says that the target is unavailable, and a reading of null is not that', async () => {
    // Arrange
    // @ts-expect-error undefined would be a reading and an unavailable target at once
    abstract class Refused extends TargetGauge<number | undefined> {}
    const missing = new Error('no such store');
    class Owner extends TargetGauge<string | null> {
      away = false;
      protected async readTarget() {
        if (this.away) throw missing;
        return null;
      }
      protected unavailable(error: unknown) {
        return error === missing;
      }
    }
    const owner = new Owner();
    await using checks = watch(owner);
    await checks.next();

    // Act
    owner.away = true;
    const away = await checks.next();

    // Assert
    assert.ok(Refused.prototype instanceof Gauge);
    assert.deepEqual(away, { state: 'changed' });
  });
});
