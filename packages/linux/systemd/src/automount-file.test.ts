import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { AutomountFile } from './automount-file.ts';
import { MountFile } from './mount-file.ts';
import type { AbsolutePath } from './names.ts';
import {
  DISTRIBUTIONS,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';

void test('an automount file has the name of its folder, the system manager and the text of its definition', () => {
  const file = new AutomountFile({
    Install: { WantedBy: ['multi-user.target'] },
    Automount: {
      Where: '/mnt/my data',
      TimeoutIdleSec: '10min',
      ExtraOptions: 'strictexpire',
      DirectoryMode: 0o700,
    },
    Unit: { Description: 'The data' },
  });

  assert.equal(file.name, 'mnt-my\\x20data.automount');
  assert.equal(file.manager, 'system');
  assert.equal(
    file.text,
    `[Unit]
Description=The data

[Automount]
DirectoryMode=0700
ExtraOptions=strictexpire
TimeoutIdleSec=10min
Where=/mnt/my data

[Install]
WantedBy=multi-user.target
`,
  );
});

void test('a folder that gives no name of a unit is a RangeError that names the key and not the folder', () => {
  assert.throws(
    () => new AutomountFile({ Automount: { Where: '/secret/../a' } }),
    {
      name: 'RangeError',
      message: 'Where of [Automount] has a ".." after a folder',
    },
  );
});

void test('an automount for a user manager, or with no folder, does not compile', () => {
  const refused = () => [
    new AutomountFile({
      // @ts-expect-error Only the system manager has automounts.
      manager: 'any',
      Automount: { Where: '/mnt/a' },
    }),
    // @ts-expect-error The name comes from the folder.
    new AutomountFile({ Automount: { DirectoryMode: 0o700 } }),
  ];

  assert.equal(typeof refused, 'function');
});

void test('an automount with a DefaultInstance does not compile', () => {
  const refused = () =>
    new AutomountFile({
      Automount: { Where: '/srv/a' },
      // @ts-expect-error systemd.unit(5): "This option has no effect in non-template unit files."
      Install: { WantedBy: ['local-fs.target'], DefaultInstance: 'x' },
    });

  assert.equal(typeof refused, 'function');
});

const FOLDERS = [
  '/mnt/my data',
  '/mnt/a-b',
  '/mnt/100%',
  '/mnt//twice/./',
  '/../mnt/up',
  `/mnt/${'d'.repeat(250)}`,
] satisfies AbsolutePath[];

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} loads an automount under the name that the class makes, and refuses another name`, async (t) => {
    // Arrange
    const mounts = FOLDERS.map(
      (Where) =>
        new MountFile({ manager: 'any', Mount: { What: 'tmpfs', Where } }),
    );
    const taken = [
      ...FOLDERS.map((Where) => new AutomountFile({ Automount: { Where } })),
      new AutomountFile({
        Unit: { OnFailure: ['basic.target'] },
        Automount: {
          Where: '/mnt/full',
          ExtraOptions: 'strictexpire',
          TimeoutIdleSec: '10min',
          DirectoryMode: 0o700,
        },
      }),
    ];
    const misnamed = {
      name: 'mnt-other.automount',
      text: '[Automount]\nWhere=/mnt/this\n',
    };
    const files = [...taken, misnamed];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, [
      ...mounts,
      new MountFile({
        manager: 'any',
        Mount: { What: 'tmpfs', Where: '/mnt/full' },
      }),
      new MountFile({
        manager: 'any',
        Mount: { What: 'tmpfs', Where: '/mnt/other' },
      }),
      ...files,
    ]);

    // Act
    const answers = await verdicts(machine, files);

    // Assert
    assert.deepEqual(answers, [
      ...taken.map(({ name }) => ({ name, says: [], state: 'loaded' })),
      {
        name: misnamed.name,
        says: ["Where= setting doesn't match unit name. Refusing."],
        state: 'bad-setting',
      },
    ]);
  }),
);
