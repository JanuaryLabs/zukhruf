import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import type { AbsolutePath } from './names.ts';
import { type SwapDefinition, SwapFile } from './swap-file.ts';
import {
  DISTRIBUTIONS,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';
import { type Text, specified } from './values.ts';

function swap(
  What: AbsolutePath,
  keys: Partial<SwapDefinition['Swap']> = {},
): SwapFile {
  return new SwapFile({ Swap: { ...keys, What } });
}

void test('a swap file has the name of its device, the system manager and the text of its definition', () => {
  const file = new SwapFile({
    Install: { WantedBy: ['swap.target'] },
    Swap: {
      What: '/var/my swapfile',
      Priority: 5,
      Options: 'discard',
      TimeoutSec: '10s',
    },
    Unit: { Description: 'The swap' },
  });

  assert.equal(file.name, 'var-my\\x20swapfile.swap');
  assert.equal(file.manager, 'system');
  assert.equal(
    file.text,
    `[Unit]
Description=The swap

[Swap]
Options=discard
Priority=5
TimeoutSec=10s
What=/var/my swapfile

[Install]
WantedBy=swap.target
`,
  );
});

void test('a path that gives no name of a unit is a RangeError that names the key and not the path', () => {
  assert.throws(() => swap('/secret/../a'), {
    name: 'RangeError',
    message: 'What of [Swap] has a ".." after a folder',
  });
});

void test('a swap for a user manager, or by its label, does not compile', () => {
  const refused = () => [
    new SwapFile({
      // @ts-expect-error Only the system manager has swaps.
      manager: 'any',
      Swap: { What: '/var/a' },
    }),
    new SwapFile({
      // @ts-expect-error The name comes from the path.
      Swap: { What: 'LABEL=a' },
    }),
  ];

  assert.equal(typeof refused, 'function');
});

void test('a swap with a DefaultInstance does not compile', () => {
  const refused = () =>
    new SwapFile({
      Swap: { What: '/var/a' },
      // @ts-expect-error systemd.unit(5): "This option has no effect in non-template unit files."
      Install: { WantedBy: ['swap.target'], DefaultInstance: 'x' },
    });

  assert.equal(typeof refused, 'function');
});

/** systemd ignores each and says so. */
const WRONG_PRIORITIES = [-2, 32768, 1.5, Number.NaN];

void test.each(
  [
    'auto',
    'discard,noauto',
    'x-systemd.makefs',
    'x-systemd.device-bound',
    'x-systemd.requires=secret.service',
    specified`x-systemd.after=%p.service`,
  ] satisfies Text[],
  (Options, index) =>
    test(`option list ${index} has an option that systemd ignores in a swap, and is a RangeError without the value`, () => {
      assert.throws(
        () => swap('/var/a', { Options }),
        (error) =>
          error instanceof RangeError &&
          error.message.startsWith('Options of [Swap]: ') &&
          !error.message.includes('secret'),
      );
    }),
);

const TAKEN = [
  swap('/var/my swapfile'),
  swap('/var/a-b'),
  swap('/var/100%'),
  swap('/var//twice/./'),
  swap('/../var/up'),
  swap(`/var/${'d'.repeat(250)}`),
  swap('/var/lowest', { Priority: -1 }),
  swap('/var/highest', { Priority: 32767, Options: 'nofail' }),
  swap('/var/options', { Options: 'discard,pri=7' }),
  // At the start, systemd names both keys: "Duplicate swap priority configuration by Priority= and Options= fields."
  swap('/var/both', { Priority: 5, Options: 'discard,pri=7' }),
  new SwapFile({
    Unit: { OnFailure: ['basic.target'] },
    Swap: {
      What: '/var/full',
      TimeoutSec: '10s',
      User: 'root',
      PrivatePIDs: false,
    },
  }),
];

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} loads each swap that the class makes, ignores the wrong priorities, and refuses another name and PrivatePIDs`, async (t) => {
    // Arrange
    const ignored = WRONG_PRIORITIES.map((Priority, index) =>
      swap(`/var/p${index}`, { Priority }),
    );
    const misnamed = {
      name: 'var-other.swap',
      text: '[Swap]\nWhat=/var/this\n',
    };
    // @ts-expect-error Only a service has processes with their own PID namespace.
    const pids = swap('/var/pids', { PrivatePIDs: true });
    const files = [...TAKEN, ...ignored, misnamed, pids];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, files);

    // Act
    const answers = await verdicts(machine, files);

    // Assert
    assert.deepEqual(answers, [
      ...TAKEN.map(({ name }) => ({ name, says: [], state: 'loaded' })),
      ...[
        '2: Sorry, swap priorities smaller than -1 may only be assigned by the kernel itself, ignoring: -2',
        '2: Swap priority out of range, ignoring: 32768',
        "2: Invalid swap priority '1.5', ignoring.",
        "2: Invalid swap priority 'NaN', ignoring.",
      ].map((says, index) => ({
        name: `var-p${index}.swap`,
        says: [says],
        state: 'loaded',
      })),
      {
        name: misnamed.name,
        says: ['Value of What= and unit name do not match, not loading.'],
        state: 'bad-setting',
      },
      {
        name: pids.name,
        says: [
          'PrivatePIDs= setting is only supported for service units. Refusing.',
        ],
        state: 'bad-setting',
      },
    ]);
  }),
);
