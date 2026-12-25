import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { SliceFile } from './slice-file.ts';
import type { SliceName } from './slice.ts';
import {
  DISTRIBUTIONS,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';

void test('a slice file has the name, the manager and the text of its definition', () => {
  const file = new SliceFile({
    manager: 'any',
    name: 'example.slice',
    Install: { WantedBy: ['default.target'] },
    Slice: {
      MemoryMax: '50%',
      ManagedOOMSwap: 'kill',
      ConcurrencyHardMax: 5,
      CPUWeight: 50,
    },
    Unit: { Description: 'Example' },
  });

  assert.equal(file.name, 'example.slice');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    `[Unit]
Description=Example

[Slice]
CPUWeight=50
ConcurrencyHardMax=5
ManagedOOMSwap=kill
MemoryMax=50%

[Install]
WantedBy=default.target
`,
  );

  const system = new SliceFile({ manager: 'system', name: 'a.slice' });
  assert.equal(system.manager, 'system');
});

/** Each is `loaded` for systemd 263 and 259 under this name. */
const NAMES: SliceName[] = [
  '-.slice',
  'a.slice',
  'a-b-c.slice',
  'a.b.slice',
  'a\\x2db.slice',
];

/** systemd refuses each, with the state `error`. */
const REFUSED_NAMES: SliceName[] = [
  '-a.slice',
  'a-.slice',
  'a--b.slice',
  'a-b--c.slice',
  '--.slice',
];

void test.each(NAMES, (name) =>
  test(`a slice file can have the name ${name}`, () => {
    assert.equal(new SliceFile({ manager: 'any', name }).name, name);
  }),
);

/** systemd.slice(5): "slice units cannot be templated". systemd says "Invalid argument" for the last one. */
void test.each([...REFUSED_NAMES, 'a@b.slice'] satisfies SliceName[], (name) =>
  test(`${name} is written, because systemd says that it refuses the slice`, () => {
    assert.equal(new SliceFile({ manager: 'any', name }).name, name);
  }),
);

void test('a name that no unit can have is a RangeError', () => {
  assert.throws(
    () => new SliceFile({ manager: 'any', name: 'a b.slice' }),
    RangeError,
  );
});

void test('the name of another unit type is a RangeError', () => {
  assert.throws(
    () =>
      new SliceFile({
        manager: 'any',
        // @ts-expect-error A slice file has the name of a slice.
        name: 'a.service',
      }),
    RangeError,
  );
});

const TAKEN = [
  ...NAMES.map((name) => new SliceFile({ manager: 'any', name })),
  new SliceFile({
    manager: 'any',
    name: 'full.slice',
    Unit: { Description: 'Full', OnSuccess: ['basic.target'] },
    Slice: {
      MemoryMax: '1G',
      ManagedOOMSwap: 'kill',
      ConcurrencySoftMax: 4,
      ConcurrencyHardMax: 'infinity',
    },
  }),
];

/** What does not compile, and what systemd says when it ignores the line. */
const IGNORED = [
  {
    file: new SliceFile({
      manager: 'any',
      name: 'on-failure.slice',
      // @ts-expect-error A slice cannot fail.
      Unit: { OnFailure: ['basic.target'] },
    }),
    says: 'Requested dependency OnFailure=basic.target ignored (slice units cannot fail).',
  },
  {
    file: new SliceFile({
      manager: 'any',
      name: 'in-slice.slice',
      // @ts-expect-error The name says in which slice it is.
      Slice: { Slice: 'a.slice' },
    }),
    says: '2: Failed to assign slice a.slice to unit in-slice.slice, ignoring: Invalid argument',
  },
];

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} loads each slice that compiles, ignores what does not, and refuses the names with an empty part`, async (t) => {
    // Arrange
    const ignored = IGNORED.map(({ file: { name, text }, says }) => ({
      name,
      text,
      says,
    }));
    const misnamed = REFUSED_NAMES.map(
      (name) => new SliceFile({ manager: 'any', name }),
    );
    const files = [...TAKEN, ...ignored, ...misnamed];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, files);

    // Act
    const answers = await verdicts(machine, files);

    // Assert
    assert.deepEqual(answers, [
      ...TAKEN.map(({ name }) => ({ name, says: [], state: 'loaded' })),
      ...ignored.map(({ name, says }) => ({
        name,
        says: [says],
        state: 'loaded',
      })),
      ...misnamed.map(({ name }) => ({ name, says: [], state: 'error' })),
    ]);
  }),
);

void test('a key of [Unit] that needs a failure or a start limit does not compile', () => {
  const refused = () =>
    new SliceFile({
      manager: 'any',
      name: 'a.slice',
      Unit: {
        JobTimeoutAction: 'none',
        SuccessAction: 'none',
        // @ts-expect-error A slice cannot fail.
        OnFailureJobMode: 'fail',
        // @ts-expect-error A slice cannot fail.
        FailureAction: 'exit',
        // @ts-expect-error A slice cannot fail.
        FailureActionExitStatus: 3,
        // @ts-expect-error A slice has no start limit.
        StartLimitIntervalSec: '1h',
        // @ts-expect-error A slice has no start limit.
        StartLimitBurst: 1,
        // @ts-expect-error A slice has no start limit.
        StartLimitAction: 'none',
      },
    });

  assert.equal(typeof refused, 'function');
});

void test('a file for any manager does not compile with what only the system manager does', () => {
  const refused = () =>
    new SliceFile({
      manager: 'any',
      name: 'a.slice',
      // @ts-expect-error A user manager takes the key and cannot do it.
      Slice: { IPAccounting: true },
    });

  assert.equal(typeof refused, 'function');
});
