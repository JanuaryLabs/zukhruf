import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { type MountDefinition, MountFile } from './mount-file.ts';
import type { AbsolutePath } from './names.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';
import { type Text, specified } from './values.ts';

function tmpfs(
  Where: AbsolutePath,
  keys: Partial<MountDefinition<'any'>['Mount']> = {},
) {
  return new MountFile({
    manager: 'any',
    Mount: { What: 'tmpfs', Type: 'tmpfs', ...keys, Where },
  });
}

void test('a mount file has the name of its folder, the manager and the text of its definition', () => {
  const file = new MountFile({
    manager: 'any',
    Install: { WantedBy: ['multi-user.target'] },
    Mount: {
      Where: '/mnt/my data',
      What: '/dev/disk/by-label/data',
      Type: 'ext4',
      Options: 'noatime',
      DirectoryMode: 0o700,
    },
    Unit: { Description: 'The data' },
  });

  assert.equal(file.name, 'mnt-my\\x20data.mount');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    `[Unit]
Description=The data

[Mount]
DirectoryMode=0700
Options=noatime
Type=ext4
What=/dev/disk/by-label/data
Where=/mnt/my data

[Install]
WantedBy=multi-user.target
`,
  );

  const system = new MountFile({
    manager: 'system',
    Mount: { What: 'tmpfs', Where: '/mnt/a' },
  });
  assert.equal(system.manager, 'system');
});

void test('a folder that gives no name of a unit is a RangeError that names the key and not the folder', () => {
  assert.throws(() => tmpfs('/secret/../a'), {
    name: 'RangeError',
    message: 'Where of [Mount] has a ".." after a folder',
  });
});

void test.each(
  [
    'auto',
    'noauto',
    'x-systemd.automount',
    'noatime,x-systemd.requires=secret.service',
    'x-systemd.device-bound=no,noauto,noatime',
    'comment=systemd.automount',
    String.raw`lowerdir=/a\\,auto`,
    specified`x-systemd.after=%p.service`,
  ] satisfies Text[],
  (Options, index) =>
    test(`option list ${index} has an option that only fstab(5) has, and is a RangeError without the value`, () => {
      assert.throws(
        () => tmpfs('/mnt/a', { Options }),
        (error) =>
          error instanceof RangeError &&
          error.message.startsWith('Options of [Mount]: ') &&
          !error.message.includes('secret'),
      );
    }),
);

/** Each shape that the types allow, with names that systemd checks against `Where`. */
const TAKEN = [
  tmpfs('/mnt/my data'),
  tmpfs('/mnt/a-b'),
  tmpfs('/mnt/100%'),
  tmpfs('/mnt/a\\b"c'),
  tmpfs('/mnt/é'),
  tmpfs('/.hidden'),
  tmpfs('/mnt//twice/./'),
  tmpfs('/../mnt/up'),
  tmpfs(`/mnt/${'d'.repeat(250)}`),
  tmpfs('/mnt/honored', {
    Options:
      'nofail,_netdev,x-initrd.mount,x-systemd.device-bound=no,x-systemd.graceful-option=usrquota,autodefrag',
  }),
  tmpfs('/mnt/escaped', { Options: 'lowerdir=/a\\,auto' }),
  // No program of systemd has such an option.
  tmpfs('/mnt/unknown', { Options: 'x-systemd.automounted,automatic=1' }),
  new MountFile({
    manager: 'system',
    Unit: { OnFailure: ['basic.target'] },
    Mount: {
      What: 'LABEL=my data',
      Where: '/mnt/full',
      Type: 'ext4',
      TimeoutSec: '10s',
      SloppyOptions: true,
      LazyUnmount: true,
      ForceUnmount: true,
      ReadWriteOnly: true,
      IPAccounting: true,
      PrivatePIDs: false,
    },
  }),
];

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} loads each mount that compiles, refuses the others, and makes nothing of an option of fstab(5)`, async (t) => {
    // Arrange
    const refused = [
      {
        // @ts-expect-error A mount has a source.
        file: new MountFile({ manager: 'any', Mount: { Where: '/mnt/none' } }),
        says: 'What= setting is missing. Refusing.',
      },
      {
        file: { name: 'mnt-other.mount', text: tmpfs('/mnt/this').text },
        says: "Where= setting doesn't match unit name. Refusing.",
      },
      {
        // @ts-expect-error Only a service has processes with their own PID namespace.
        file: tmpfs('/mnt/pids', { PrivatePIDs: true }),
        says: 'PrivatePIDs= setting is only supported for service units. Refusing.',
      },
    ];
    const ignored = {
      name: 'mnt-fstab.mount',
      text: '[Mount]\nWhat=tmpfs\nWhere=/mnt/fstab\nOptions=x-systemd.wants=basic.target,x-systemd.rw-only\n',
    };
    const files = [...TAKEN, ignored, ...refused.map(({ file }) => file)];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, files);

    // Act
    const answers = await verdicts(machine, files);
    const shown = await machine.exec({
      Cmd: ['systemctl', 'show', '-p', 'Wants,ReadWriteOnly', ignored.name],
      ...ROOT,
    });

    // Assert
    assert.deepEqual(answers, [
      ...[...TAKEN, ignored].map(({ name }) => ({
        name,
        says: [],
        state: 'loaded',
      })),
      ...refused.map(({ file: { name }, says }) => ({
        name,
        says: [says],
        state: 'bad-setting',
      })),
    ]);
    assert.deepEqual(shown.output.trim().split('\n').toSorted(), [
      'ReadWriteOnly=no',
      'Wants=',
    ]);
  }),
);

void test('a file for any manager does not compile with what only the system manager does', () => {
  // @ts-expect-error A user manager takes the key and cannot do it.
  const refused = () => tmpfs('/mnt/a', { IPAccounting: true });

  assert.equal(typeof refused, 'function');
});

void test('a mount of a folder that is no absolute path does not compile', () => {
  const refused = () =>
    new MountFile({
      manager: 'any',
      // @ts-expect-error The name comes from the path, which starts at the root.
      Mount: { What: 'tmpfs', Where: 'mnt/a' },
    });

  assert.equal(typeof refused, 'function');
});

void test('a mount with a DefaultInstance does not compile', () => {
  const refused = () =>
    new MountFile({
      manager: 'any',
      Mount: { What: 'tmpfs', Where: '/srv/a' },
      // @ts-expect-error systemd.unit(5): "This option has no effect in non-template unit files."
      Install: { WantedBy: ['local-fs.target'], DefaultInstance: 'x' },
    });

  assert.equal(typeof refused, 'function');
});
