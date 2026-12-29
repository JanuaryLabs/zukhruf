import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DropInFile, type Families } from './drop-in-file.ts';
import { PathFile } from './path-file.ts';
import { ServiceFile } from './service-file.ts';
import type { ServiceName } from './service.ts';
import { SocketFile } from './socket-file.ts';
import {
  DEBIAN,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';
import { TimerFile } from './timer-file.ts';
import { CalendarExpression, specified } from './values.ts';

const name = '10-limits.conf';

void test('a drop-in has the unit, the name, the manager and the text of its definition', () => {
  const file = new DropInFile({
    manager: 'any',
    unit: 'nginx.service',
    name,
    Service: { MemoryMax: '1G', ExecStartPre: { reset: true } },
    Unit: { After: ['db.service'] },
  });

  assert.equal(file.unit, 'nginx.service');
  assert.equal(file.name, '10-limits.conf');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    '[Unit]\nAfter=db.service\n\n[Service]\nExecStartPre=\nMemoryMax=1G\n',
  );
});

void test('a/b.conf is no name of a drop-in', () => {
  assert.throws(
    () => new DropInFile({ manager: 'any', unit: 'service', name: 'a/b.conf' }),
    RangeError,
  );
});

void test('../a.service is no unit of a drop-in', () => {
  assert.throws(
    () => new DropInFile({ manager: 'any', unit: '../a.service', name }),
    RangeError,
  );
});

void test('systemd changes the units of a type, a prefix, a template and a name, and what a drop-in resets', async (t) => {
  // Arrange
  const service = (unit: `${string}.service`) =>
    new ServiceFile({
      manager: 'any',
      name: unit,
      Unit: { ConditionPathExists: ['/nope'] },
      Service: {
        Type: 'oneshot',
        ExecStart: [['/bin/cat']],
        Environment: { BASE: '1' },
        StandardInput: { data: [{ StandardInputText: 'base' }] },
        StandardOutput: { file: `/run/${unit}` },
        CapabilityBoundingSet: ['CAP_CHOWN'],
        Delegate: ['cpu'],
      },
    });
  const units = [
    service('di-a.service'),
    service('di-b.service'),
    service('work@.service'),
    new TimerFile({
      manager: 'any',
      name: 'di.timer',
      Timer: {
        OnCalendar: [new CalendarExpression('daily', '')],
        OnActiveSec: ['50h'],
        Unit: 'di-a.service',
      },
    }),
    new TimerFile({
      manager: 'any',
      name: 'said.timer',
      Timer: { OnActiveSec: ['50h'] },
    }),
    service('said.service'),
    new SocketFile({
      manager: 'any',
      name: 'di.socket',
      Socket: {
        Listen: [{ ListenStream: '/run/old' }, { ListenFIFO: '/run/fifo' }],
        Service: 'di-a.service',
      },
    }),
  ];
  const conf = '10.conf';
  const dropIns = [
    new DropInFile({
      manager: 'any',
      unit: 'service',
      name: '1-type.conf',
      Service: { Environment: { TYPE: '1' } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'di-.service',
      name: '2-prefix.conf',
      Service: { Environment: { PREFIX: '1' } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'work@.service',
      name: '3-template.conf',
      Service: { Environment: { reset: true, then: { TEMPLATE: '1' } } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'work@x.service',
      name: '4-instance.conf',
      Service: { Environment: { INSTANCE: '1' } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'di-a.service',
      name: conf,
      Unit: { Conditions: { reset: true } },
      Service: {
        StandardInput: {
          reset: true,
          then: { data: [{ StandardInputText: 'new' }] },
        },
        CapabilityBoundingSet: { reset: true, then: ['CAP_KILL'] },
        Delegate: { reset: true, then: ['io'] },
      },
      Install: { WantedBy: ['multi-user.target'] },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'di-b.service',
      name: conf,
      Unit: {
        ConditionFileNotEmpty: ['/nope'],
        Conditions: { reset: true },
      },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'di.timer',
      name: conf,
      Timer: { OnBootSec: ['60h'], Timers: { reset: true } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'said.timer',
      name: conf,
      Timer: { Unit: specified`job.%%i` },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'di.socket',
      name: conf,
      Socket: {
        Listen: { reset: true, then: [{ ListenStream: '/run/new' }] },
      },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'dev-null.device',
      name: conf,
      Unit: { Wants: ['basic.target'] },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'scope',
      name: conf,
      Scope: { TasksMax: 77 },
    }),
  ];
  const files = dropIns.map(({ unit, name: file, text }) => ({
    name: `${unit}.d/${file}`,
    text,
  }));
  await using machine = await startMachine(DEBIAN, t.signal);
  await loadUnitFiles(machine, SYSTEM_MANAGER, [
    ...units,
    ...files,
    {
      name: 'di-a.service.d/.hidden.conf',
      text: '[Service]\nEnvironment=HIDDEN=1\n',
    },
  ]);

  // Act
  const answers = await verdicts(
    machine,
    units.filter((unit) => unit.name !== 'work@.service'),
  );
  const { exitCode, stdout, output } = await machine.exec({
    Cmd: [
      'sh',
      '-ec',
      `
          show() { systemctl show --value --property "$@" | sed 's/ ;.*//'; }
          show Environment di-a.service
          show Environment work@x.service
          show CapabilityBoundingSet di-a.service
          show DelegateControllers di-a.service
          show TimersCalendar di.timer
          show TimersMonotonic di.timer
          show Listen di.socket
          show Wants dev-null.device
          systemd-run --quiet --scope sh -c 'systemctl show --value --property TasksMax "$(sed "s|.*/||" /proc/self/cgroup)"'
          systemctl start di-a.service di-b.service
          cat /run/di-a.service
          test ! -e /run/di-b.service
          systemctl enable di-a.service 2>/dev/null
          systemctl is-enabled di-a.service
        `,
    ],
    ...ROOT,
  });

  // Assert
  assert.deepEqual(
    answers,
    answers.map(({ name: unit }) => ({
      name: unit,
      says:
        unit === 'said.timer'
          ? ['10.conf:2: Unit type not valid, ignoring: job.%%i']
          : [],
      state: 'loaded',
    })),
  );
  assert.equal(exitCode, 0, output);
  assert.deepEqual(stdout.split('\n'), [
    'BASE=1 TYPE=1 PREFIX=1',
    'TEMPLATE=1 INSTANCE=1',
    'cap_kill',
    'io',
    '{ OnBootUSec=2d 12h',
    '/run/new (Stream)',
    'basic.target',
    '77',
    'new',
    'enabled',
    '',
  ]);
});

const RESET = { reset: true } as const;
/** Each family that a service can have, as a drop-in resets it, and the properties that it takes away. */
const SERVICE_FAMILIES = {
  Conditions: { Unit: { Conditions: RESET }, clears: ['Conditions'] },
  Asserts: { Unit: { Asserts: RESET }, clears: ['Asserts'] },
  BindMounts: {
    Service: { BindMounts: RESET },
    clears: ['BindPaths', 'BindReadOnlyPaths'],
  },
  LoadCredentials: {
    Service: { LoadCredentials: RESET },
    clears: ['LoadCredential', 'LoadCredentialEncrypted'],
  },
  SetCredentials: {
    Service: { SetCredentials: RESET },
    clears: ['SetCredential', 'SetCredentialEncrypted'],
  },
  IOSchedulingClassAndPriority: {
    Service: { IOSchedulingClassAndPriority: RESET },
    clears: ['IOSchedulingClass', 'IOSchedulingPriority'],
  },
  CPUSchedulingPolicyAndPriority: {
    Service: { CPUSchedulingPolicyAndPriority: RESET },
    clears: ['CPUSchedulingPolicy', 'CPUSchedulingPriority'],
  },
  RuntimeDirectoryAndMode: {
    Service: { RuntimeDirectoryAndMode: RESET },
    clears: ['RuntimeDirectory', 'RuntimeDirectoryMode'],
  },
  StateDirectoryAndMode: {
    Service: { StateDirectoryAndMode: RESET },
    clears: ['StateDirectory', 'StateDirectoryMode'],
  },
  CacheDirectoryAndMode: {
    Service: { CacheDirectoryAndMode: RESET },
    clears: ['CacheDirectory', 'CacheDirectoryMode'],
  },
  LogsDirectoryAndMode: {
    Service: { LogsDirectoryAndMode: RESET },
    clears: ['LogsDirectory', 'LogsDirectoryMode'],
  },
  ConfigurationDirectoryAndMode: {
    Service: { ConfigurationDirectoryAndMode: RESET },
    clears: ['ConfigurationDirectory', 'ConfigurationDirectoryMode'],
  },
} satisfies Record<Exclude<keyof Families, 'Timers' | 'Paths'>, object>;
/** In the machine: prints which of the properties a unit has lost. A case has the names of a unit with no value, of one with the values, and of one with the values and a drop-in. */
const LOST = String.raw`
  const { execFileSync } = require('node:child_process');
  const { cases, properties } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const read = (unit) => {
    const path = '/org/freedesktop/systemd1/unit/' + unit.replaceAll(/[^a-z\d]/gi, (sign) => '_' + sign.charCodeAt(0).toString(16));
    const args = ['--json=short', 'call', 'org.freedesktop.systemd1', path, 'org.freedesktop.DBus.Properties', 'GetAll', 's', ''];
    const all = JSON.parse(execFileSync('busctl', args, { encoding: 'utf8' })).data[0];
    return Object.fromEntries(properties.filter((name) => name in all).map((name) => [name, JSON.stringify(all[name].data)]));
  };
  console.log(JSON.stringify(cases.map((units) => {
    const [none, given, left] = units.map(read);
    return Object.keys(given).filter((name) => left[name] !== given[name])
      .map((name) => (left[name] === none[name] ? name : name + ' is ' + left[name]));
  })));
`;

void test('on systemd the reset of a family takes away each member and nothing else', async (t) => {
  // Arrange
  const Unit = 'basic.target';
  const service = (unit: `${string}.service`) =>
    new ServiceFile({
      manager: 'any',
      name: unit,
      Unit: {
        ConditionHost: ['a'],
        ConditionPathExists: ['/a'],
        AssertHost: ['a'],
        AssertPathExists: ['/a'],
      },
      Service: {
        Type: 'oneshot',
        ExecStart: [['/bin/true']],
        BindPaths: ['/a'],
        BindReadOnlyPaths: ['/b'],
        LoadCredential: [{ id: 'a', path: '/a' }],
        LoadCredentialEncrypted: [{ id: 'b', path: '/b' }],
        ImportCredential: ['c'],
        SetCredential: { d: 'd' },
        SetCredentialEncrypted: { e: new Uint8Array([1]) },
        IOSchedulingClass: 'idle',
        IOSchedulingPriority: 2,
        CPUSchedulingPolicy: 'rr',
        CPUSchedulingPriority: 50,
        CPUSchedulingResetOnFork: true,
        RuntimeDirectory: ['a'],
        RuntimeDirectoryMode: 0o700,
        StateDirectory: ['a'],
        StateDirectoryMode: 0o700,
        CacheDirectory: ['a'],
        CacheDirectoryMode: 0o700,
        LogsDirectory: ['a'],
        LogsDirectoryMode: 0o700,
        ConfigurationDirectory: ['a'],
        ConfigurationDirectoryMode: 0o700,
      },
    });
  const timer = (unit: `${string}.timer`) =>
    new TimerFile({
      manager: 'any',
      name: unit,
      Timer: {
        OnCalendar: [new CalendarExpression('daily', '')],
        OnActiveSec: ['1h'],
        OnBootSec: ['1h'],
        OnStartupSec: ['1h'],
        OnUnitActiveSec: ['1h'],
        OnUnitInactiveSec: ['1h'],
        OnClockChange: true,
        OnTimezoneChange: true,
        Unit,
      },
    });
  const path = (unit: `${string}.path`) =>
    new PathFile({
      manager: 'any',
      name: unit,
      Path: {
        PathExists: ['/a'],
        PathExistsGlob: ['/a'],
        PathChanged: ['/a'],
        PathModified: ['/a'],
        DirectoryNotEmpty: ['/a'],
        Unit,
      },
    });
  const rows = [
    ...Object.values(SERVICE_FAMILIES).map(
      ({ clears, ...sections }, index) => ({
        given: service(`given-${index}.service`),
        reset: service(`reset-${index}.service`),
        dropIn: new DropInFile({
          manager: 'any',
          unit: `reset-${index}.service`,
          name,
          ...sections,
        }),
        none: 'none.service',
        clears,
      }),
    ),
    {
      given: timer('given.timer'),
      reset: timer('reset.timer'),
      dropIn: new DropInFile({
        manager: 'any',
        unit: 'reset.timer',
        name,
        Timer: { Timers: RESET },
      }),
      none: 'none.timer',
      clears: ['TimersCalendar', 'TimersMonotonic'],
    },
    {
      given: path('given.path'),
      reset: path('reset.path'),
      dropIn: new DropInFile({
        manager: 'any',
        unit: 'reset.path',
        name,
        Path: { Paths: RESET },
      }),
      none: 'none.path',
      clears: ['Paths'],
    },
  ];
  await using machine = await startMachine(DEBIAN, t.signal);
  await loadUnitFiles(machine, SYSTEM_MANAGER, [
    ...rows.flatMap(({ given, reset, dropIn }) => [
      given,
      reset,
      { name: `${dropIn.unit}.d/${dropIn.name}`, text: dropIn.text },
    ]),
    { name: 'none.service', text: '[Service]\nExecStart=/bin/true\n' },
    { name: 'none.timer', text: '[Timer]\nOnClockChange=yes\n' },
    { name: 'none.path', text: '[Path]\n' },
  ]);

  // Act
  const { exitCode, stdout, output } = await machine.exec(
    { Cmd: ['node', '-e', LOST], ...ROOT },
    {
      stdin: JSON.stringify({
        cases: rows.map(({ none, given, reset }) => [
          none,
          given.name,
          reset.name,
        ]),
        properties: [
          ...rows.flatMap(({ clears }) => clears),
          'ImportCredential',
          'CPUSchedulingResetOnFork',
          'OnClockChange',
          'OnTimezoneChange',
        ],
      }),
    },
  );

  // Assert
  assert.equal(exitCode, 0, output);
  assert.deepEqual(
    JSON.parse(stdout),
    rows.map(({ clears }) => clears),
  );
});

/** The names of a wide type, which the types cannot tell apart. */

void test('a drop-in for foo-.service with a wide type refuses [Install], and refuses DefaultInstance', () => {
  const unit: ServiceName = 'foo-.service';
  const refused = { name: 'RangeError', message: /^Install: / };
  const Install: object = { DefaultInstance: 'secret' };

  assert.throws(
    () =>
      new DropInFile({
        manager: 'any',
        unit,
        name,
        Install: { WantedBy: ['basic.target'] },
      }).text,
    refused,
  );
  assert.throws(
    () => new DropInFile({ manager: 'any', unit, name, Install }).text,
    refused,
  );
});
