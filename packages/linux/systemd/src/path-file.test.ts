import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { type PathDefinition, PathFile } from './path-file.ts';
import type { PathName } from './path.ts';
import { ServiceFile } from './service-file.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';
import { specified } from './values.ts';

function path(name: PathName, Path: PathDefinition<'any'>['Path']) {
  return new PathFile({ manager: 'any', name, Path });
}

void test('a path file has the name, the manager and the text of its definition', () => {
  const file = new PathFile({
    manager: 'any',
    name: 'com.example.inbox.path',
    Install: { WantedBy: ['paths.target'] },
    Path: {
      Unit: 'com.example.db.service',
      TriggerLimitIntervalSec: '10s',
      TriggerLimitBurst: 5,
      DirectoryNotEmpty: ['/home/me/inbox', '/home/me/outbox'],
      MakeDirectory: true,
    },
    Unit: { Description: 'The inbox' },
  });

  assert.equal(file.name, 'com.example.inbox.path');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    `[Unit]
Description=The inbox

[Path]
DirectoryNotEmpty=/home/me/inbox
DirectoryNotEmpty=/home/me/outbox
MakeDirectory=true
TriggerLimitBurst=5
TriggerLimitIntervalSec=10s
Unit=com.example.db.service

[Install]
WantedBy=paths.target
`,
  );

  const system = new PathFile({
    manager: 'system',
    name: 'a.path',
    Path: { PathExists: ['/run/a'] },
  });
  assert.equal(system.manager, 'system');
});

void test('a name that systemd does not take, or of another unit type, is a RangeError', () => {
  assert.throws(() => path('a b.path', { PathExists: ['/run/a'] }), RangeError);
  assert.throws(
    () =>
      new PathFile({
        manager: 'any',
        // @ts-expect-error A path file has the name of a path.
        name: 'a.service',
        Path: { PathExists: ['/run/a'] },
      }),
    RangeError,
  );
});

/** Each shape that the types allow. */
const TAKEN = [
  path('exists.path', { PathExists: ['/run/a', '/run/b'] }),
  path('glob.path', { PathExistsGlob: ['/run/a*'] }),
  path('changed.path', { PathChanged: [specified`%t/a`] }),
  path('modified.path', { PathModified: ['/run/a'] }),
  path('not-empty.path', {
    DirectoryNotEmpty: ['/run/a'],
    MakeDirectory: true,
    DirectoryMode: 0o700,
  }),
  path('all.path', {
    PathExists: ['/run/a'],
    PathExistsGlob: ['/run/a*'],
    PathChanged: ['/run/a'],
    PathModified: ['/run/a'],
    DirectoryNotEmpty: ['/run/a'],
    Unit: 'basic.target',
  }),
  path('some-made.path', {
    PathExists: ['/run/a'],
    PathChanged: ['/run/b'],
    MakeDirectory: true,
  }),
  path('no-folder.path', { PathExists: ['/run/a'], MakeDirectory: false }),
  path('specified.path', {
    PathExists: ['/run/a'],
    Unit: specified`basic.target`,
  }),
  path('end@one.path', {
    PathExists: ['/run/a'],
    Unit: specified`job@%i.service`,
  }),
  path('end@a.service.path', {
    PathExists: ['/run/a'],
    Unit: specified`job@%i`,
  }),
  path('end@service.path', { PathExists: ['/run/a'], Unit: specified`job.%i` }),
  path('end@vice.path', { PathExists: ['/run/a'], Unit: specified`job.ser%i` }),
  path('end@serv.path', { PathExists: ['/run/a'], Unit: specified`job.%iice` }),
  path('end@two.path', { PathExists: ['/run/a'], Unit: specified`x-%n` }),
];

/** What does not compile, and what systemd says when it loads the unit and ignores the key. */
const IGNORED = [
  {
    file: path('self.path', {
      PathExists: ['/run/a'],
      // @ts-expect-error A path starts no path.
      Unit: 'self.path',
    }),
    says: ['3: Units cannot trigger themselves, ignoring: self.path'],
  },
  ...[
    path('path-of-path.path', {
      PathExists: ['/run/a'],
      // @ts-expect-error systemd.path(5) allows no `.path` here, and systemd takes one.
      Unit: 'exists.path',
    }),
    // @ts-expect-error systemd makes no folder for PathExists=.
    path('make-exists.path', {
      PathExists: ['/run/make/exists'],
      MakeDirectory: true,
    }),
    // @ts-expect-error It makes none for PathExistsGlob= either.
    path('make-glob.path', {
      PathExistsGlob: ['/run/make/glob'],
      MakeDirectory: true,
    }),
    // @ts-expect-error With no folder to make, there is none to have the mode.
    path('mode-alone.path', {
      PathChanged: ['/run/make/mode'],
      DirectoryMode: 0o700,
    }),
  ].map((file) => ({ file, says: [] })),
];

/** What does not compile, and what systemd refuses. */
const REFUSED = [
  // @ts-expect-error A path unit has a path to watch.
  path('none.path', { MakeDirectory: true }),
  // @ts-expect-error The same with no key at all.
  path('no-key.path', {}),
  path('empty.path', {
    // @ts-expect-error The list has one or more.
    PathExists: [],
  }),
];

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} loads each path unit that compiles, refuses one with no path, ignores the other keys, and starts the service of the name when the path is there`, async (t) => {
    // Arrange
    const files = [...TAKEN, ...IGNORED.map(({ file }) => file), ...REFUSED];
    const run = [
      path('run.path', { PathExists: ['/run/go'] }),
      new ServiceFile({
        manager: 'any',
        name: 'run.service',
        Service: {
          Type: 'oneshot',
          ExecStart: [
            ['/bin/rm', '/run/go'],
            ['/bin/touch', '/run/ran'],
          ],
        },
      }),
    ];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, [...files, ...run]);

    // Act
    const answers = await verdicts(machine, files);
    const ran = await machine.exec({
      Cmd: [
        'sh',
        '-c',
        "systemctl start run.path && touch /run/go && timeout 20 sh -c 'until [ -e /run/ran ]; do sleep 0.1; done'",
      ],
      ...ROOT,
    });

    // Assert
    assert.deepEqual(answers, [
      ...TAKEN.map(({ name }) => ({ name, says: [], state: 'loaded' })),
      ...IGNORED.map(({ file: { name }, says }) => ({
        name,
        says,
        state: 'loaded',
      })),
      ...REFUSED.map(({ name }) => ({
        name,
        says: ['Path unit lacks path setting. Refusing.'],
        state: 'bad-setting',
      })),
    ]);
    assert.equal(ran.exitCode, 0, ran.output);
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} makes the folders that MakeDirectory compiles with, and no other`, async (t) => {
    // Arrange
    const Unit = 'basic.target';
    const files = [
      path('changed.path', {
        PathChanged: ['/run/make/changed'],
        MakeDirectory: true,
        DirectoryMode: 0o700,
        Unit,
      }),
      path('modified.path', {
        PathModified: ['/run/make/modified'],
        MakeDirectory: true,
        Unit,
      }),
      path('not-empty.path', {
        DirectoryNotEmpty: ['/run/make/not-empty'],
        MakeDirectory: true,
        Unit,
      }),
      // @ts-expect-error systemd makes no folder for PathExists= and PathExistsGlob=.
      path('exists.path', {
        PathExists: ['/run/make/exists'],
        PathExistsGlob: ['/run/make/glob'],
        MakeDirectory: true,
        Unit,
      }),
    ];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, files);

    // Act
    const { output } = await machine.exec({
      Cmd: [
        'sh',
        '-c',
        'systemctl start "$@" && stat -c "%n %a" /run/make/*',
        'sh',
        ...files.map(({ name }) => name),
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(
      output,
      '/run/make/changed 700\n/run/make/modified 755\n/run/make/not-empty 755\n',
    );
  }),
);
