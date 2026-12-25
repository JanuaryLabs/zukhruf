import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DropInFile, type Families } from './drop-in-file.ts';
import { PathFile } from './path-file.ts';
import { ServiceFile } from './service-file.ts';
import type { ServiceName } from './service.ts';
import { SocketFile } from './socket-file.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  RUNNER,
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

void test.each(['.hidden.conf', '.conf', 'a/b.conf'] as const, (wrong) =>
  test(`${wrong} is no name of a drop-in`, () => {
    assert.throws(
      () => new DropInFile({ manager: 'any', unit: 'service', name: wrong }),
      RangeError,
    );
  }),
);

void test.each(['a b.service', '../a.service', '.service'] as const, (unit) =>
  test(`${unit} is no unit of a drop-in`, () => {
    assert.throws(
      () => new DropInFile({ manager: 'any', unit, name }),
      RangeError,
    );
  }),
);

void test.each(
  ['noauto', { reset: true, then: 'noauto' }] as const,
  (Options) =>
    test(`the Options ${JSON.stringify(Options)} of a mount and of a swap are a RangeError, because only fstab(5) has them`, () => {
      assert.throws(
        () =>
          new DropInFile({
            manager: 'any',
            unit: 'a.mount',
            name,
            Mount: { Options },
          }),
        { name: 'RangeError', message: /^Options of \[Mount\]: noauto / },
      );
      assert.throws(
        () =>
          new DropInFile({
            manager: 'system',
            unit: 'swap',
            name,
            Swap: { Options },
          }),
        { name: 'RangeError', message: /^Options of \[Swap\]: noauto / },
      );
    }),
);

void test('the options of a mount can go away with no value after them', () => {
  const { text } = new DropInFile({
    manager: 'any',
    unit: 'a.mount',
    name,
    Mount: { Options: { reset: true } },
  });

  assert.equal(text, '[Mount]\nOptions=\n');
});

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} changes the units of a type, a prefix, a template and a name, and what a drop-in resets`, async (t) => {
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
    await using machine = await startMachine(distribution, t.signal);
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
  }),
);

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

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`on systemd ${distribution.release} the reset of a family takes away each member and nothing else`, async (t) => {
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
    await using machine = await startMachine(distribution, t.signal);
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
  }),
);

/** Why the keys of `ResetInVain` have no reset: with the empty value, a unit is not as one without the key. The manager of `runner` starts the units here, so they run while it starts. `StartupMemoryLow` is not here: systemd 259 does not obey it. */
void test.each(DISTRIBUTIONS, (distribution) =>
  test(`on systemd ${distribution.release} the empty value of a key that has no reset, though systemd takes it, is not its default`, async (t) => {
    // Arrange
    const service = [
      '[Unit]',
      'DefaultDependencies=no',
      '[Service]',
      'Type=oneshot',
      'RemainAfterExit=yes',
      'Slice=low.slice',
      'TimeoutStopSec=33',
      'MemoryMax=50M',
      'MemoryHigh=48M',
      'MemorySwapMax=7M',
      'MemoryZSwapMax=6M',
      `ExecStart=/bin/sh -c 'cd /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup) && cat memory.max memory.high memory.swap.max memory.zswap.max memory.low memory.min /proc/self/oom_score_adj > /tmp/%N'`,
    ];
    const units = {
      'none.service': service,
      'empty.service': [
        ...service,
        'StartupMemoryMax=',
        'StartupMemoryHigh=',
        'StartupMemorySwapMax=',
        'StartupMemoryZSwapMax=',
        'OOMScoreAdjust=',
        'TimeoutAbortSec=',
        'MemoryLow=',
        'MemoryMin=',
      ],
      'low.slice': [
        '[Slice]',
        'MemoryLow=5M',
        'MemoryMin=4M',
        'DefaultMemoryLow=5M',
        'DefaultMemoryMin=4M',
      ],
      'default.target.d/1.conf': [
        '[Unit]',
        'Wants=none.service empty.service',
        'After=none.service empty.service',
      ],
    };
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles([
      ...Object.entries(units).map(([file, lines]) => ({
        path: `/etc/systemd/user/${file}`,
        data: `${lines.join('\n')}\n`,
        mode: 0o644,
      })),
      {
        path: '/etc/systemd/user.conf.d/1.conf',
        data: '[Manager]\nDefaultOOMScoreAdjust=123\nDefaultTimeoutAbortSec=7\n',
        mode: 0o644,
      },
    ]);
    const restarted = await machine.exec({
      Cmd: ['systemctl', 'restart', 'user@1001.service'],
      ...ROOT,
    });
    assert.equal(restarted.exitCode, 0, restarted.output);

    // Act
    const { exitCode, stdout, output } = await machine.exec({
      Cmd: [
        'sh',
        '-ec',
        `
          systemctl --user is-system-running --wait >/dev/null || true
          for unit in none empty; do
            xargs echo $unit < /tmp/$unit
            systemctl --user show --value -p TimeoutAbortUSec $unit.service
          done
        `,
      ],
      ...RUNNER,
    });

    // Assert
    assert.equal(exitCode, 0, output);
    // Only 259 has the defaults of a slice.
    const low = distribution.release === 259 ? '5242880 4194304' : '0 0';
    assert.deepEqual(stdout.trim().split('\n'), [
      `none 52428800 50331648 7340032 6291456 ${low} 123`,
      '7s',
      // 100 is the one of the user manager itself.
      'empty max max max max 0 0 100',
      '33s',
    ]);
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`on systemd ${distribution.release} a reset in [Install] takes away the list of its key, and an empty Also takes nothing away`, async (t) => {
    // Arrange
    const Service = {
      Type: 'oneshot',
      ExecStart: [['/bin/true']],
    } as const;
    const lists = {
      Alias: ['in-alias.service'],
      RequiredBy: ['sockets.target'],
      UpheldBy: ['paths.target'],
      WantedBy: ['timers.target'],
    } as const;
    const dropIns = [
      { Alias: RESET },
      { RequiredBy: RESET },
      { UpheldBy: RESET },
      { WantedBy: { ...RESET, then: ['basic.target'] } },
    ] as const;
    const units = [
      ...dropIns.map(
        (_, index) =>
          new ServiceFile({
            manager: 'any',
            name: `in-${index}.service`,
            Service,
            Install: lists,
          }),
      ),
      new ServiceFile({
        manager: 'any',
        name: 'in-each@.service',
        Service,
        Install: { WantedBy: ['timers.target'], DefaultInstance: 'one' },
      }),
      new ServiceFile({
        manager: 'any',
        name: 'in-also.service',
        Service,
        Install: { WantedBy: ['timers.target'], Also: ['in-other.service'] },
      }),
      new ServiceFile({
        manager: 'any',
        name: 'in-other.service',
        Service,
        Install: { WantedBy: ['timers.target'] },
      }),
    ];
    const files = [
      ...dropIns.map(
        (Install, index) =>
          new DropInFile({
            manager: 'any',
            unit: `in-${index}.service`,
            name,
            Install,
          }),
      ),
      new DropInFile({
        manager: 'any',
        unit: 'in-each@.service',
        name,
        Install: { DefaultInstance: { ...RESET, then: 'two' } },
      }),
    ].map((file) => ({ name: `${file.unit}.d/${file.name}`, text: file.text }));
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, [
      ...units,
      ...files,
      { name: 'in-also.service.d/1.conf', text: '[Install]\nAlso=\n' },
    ]);

    // Act
    const { exitCode, stdout, output } = await machine.exec({
      Cmd: [
        'sh',
        '-ec',
        `
          cd /etc/systemd/system
          for unit in in-0 in-1 in-2 in-3 in-each@ in-also; do
            systemctl enable $unit.service 2>/dev/null
            find . -type l -lname '*/in-*' -printf '%P ' | tr ' ' '\\n' | sort | xargs echo $unit
            find . -type l -lname '*/in-*' -delete
          done
        `,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(exitCode, 0, output);
    assert.deepEqual(stdout.trim().split('\n'), [
      'in-0 paths.target.upholds/in-0.service sockets.target.requires/in-0.service timers.target.wants/in-0.service',
      'in-1 in-alias.service paths.target.upholds/in-1.service timers.target.wants/in-1.service',
      'in-2 in-alias.service sockets.target.requires/in-2.service timers.target.wants/in-2.service',
      'in-3 basic.target.wants/in-3.service in-alias.service paths.target.upholds/in-3.service sockets.target.requires/in-3.service',
      'in-each@ timers.target.wants/in-each@two.service',
      'in-also timers.target.wants/in-also.service timers.target.wants/in-other.service',
    ]);
  }),
);

void test('what systemd refuses or ignores in a drop-in does not compile', () => {
  const socketOfService = {
    manager: 'any',
    unit: 'a.service',
    name,
    Socket: {},
  } as const;
  const refused = () => [
    // @ts-expect-error A socket has its own section.
    new DropInFile({ manager: 'any', unit: 'a.service', name, Socket: {} }),
    // @ts-expect-error The same for keys that come from a variable.
    new DropInFile(socketOfService),
    new DropInFile({
      manager: 'any',
      unit: 'com.example.a.service',
      name,
      // @ts-expect-error The same for a name with more than one dot.
      Socket: {},
    }),
    // @ts-expect-error The same for a type.
    new DropInFile({ manager: 'any', unit: 'service', name, Socket: {} }),
    new DropInFile({
      manager: 'any',
      unit: 'a.service',
      name,
      // @ts-expect-error systemd takes no dependency away.
      Unit: { After: { reset: true } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.service',
      name,
      // @ts-expect-error systemd ignores `PrivateTmp=`.
      Service: { PrivateTmp: { reset: true } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.service',
      name,
      // @ts-expect-error `Delegate=` turns the delegation on.
      Service: { Delegate: { reset: true } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.service',
      name,
      // @ts-expect-error `StandardInputData=` changes nothing for another input.
      Service: { StandardInput: { reset: true } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.service',
      name,
      Service: {
        // @ts-expect-error After the reset, systemd takes it away from nothing.
        CapabilityBoundingSet: { reset: true, then: { deny: ['CAP_KILL'] } },
      },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.slice',
      name,
      // @ts-expect-error A slice cannot fail.
      Unit: { OnFailure: ['b.service'] },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.device',
      name,
      // @ts-expect-error A device cannot fail.
      Unit: { OnFailure: ['b.service'] },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.slice',
      name,
      // @ts-expect-error A slice cannot fail.
      Unit: { FailureAction: 'exit' },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'device',
      name,
      // @ts-expect-error A device has no start limit.
      Unit: { StartLimitBurst: 1 },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.mount',
      name,
      // @ts-expect-error Only a service has it.
      Mount: { PrivatePIDs: true },
    }),
    new DropInFile({
      manager: 'system',
      unit: 'a.swap',
      name,
      // @ts-expect-error Only a service has it.
      Swap: { PrivatePIDs: true },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.slice',
      name,
      // @ts-expect-error The name of a slice gives its parent.
      Slice: { Slice: 'b.slice' },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.socket',
      name,
      // @ts-expect-error Only a service has it.
      Socket: { PrivatePIDs: true },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.timer',
      name,
      // @ts-expect-error systemd.timer(5) allows no timer here.
      Timer: { Unit: 'b.timer' },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.path',
      name,
      // @ts-expect-error systemd.path(5) allows no path here.
      Path: { Unit: 'b.path' },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.service',
      name,
      // @ts-expect-error The steps lead to a longest delay.
      Service: { RestartMaxDelaySec: 'infinity' },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.service',
      name,
      // @ts-expect-error A random delay has an end.
      Service: { RestartRandomizedDelaySec: 'infinity' },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.scope',
      name,
      // @ts-expect-error A scope has no unit file, so nothing enables it.
      Install: { WantedBy: ['basic.target'] },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.service',
      name,
      // @ts-expect-error Only the system manager obeys it.
      Service: { IPAccounting: true },
    }),
    // @ts-expect-error A user manager has no swaps.
    new DropInFile({ manager: 'any', unit: 'a.swap', name }),
    // @ts-expect-error Nor automounts.
    new DropInFile({ manager: 'any', unit: 'automount', name }),
    new DropInFile({
      manager: 'any',
      unit: 'a.slice',
      name,
      // @ts-expect-error `TasksMax=` is the default of a service, and no default of a slice.
      Slice: { TasksMax: { reset: true } },
    }),
    new DropInFile({
      manager: 'any',
      unit: 'a.service',
      name,
      // @ts-expect-error systemd ignores `Also=`.
      Install: { Also: { reset: true } },
    }),
  ];

  assert.equal(typeof refused, 'function');
});

void test('[Install] compiles for a unit, and not for a type or a name prefix, whose drop-ins systemctl enable does not read', () => {
  const Install = { WantedBy: ['basic.target'] } as const;
  const { text } = new DropInFile({
    manager: 'any',
    unit: 'com.example-a.service',
    name,
    Install,
  });
  const taken = [
    new DropInFile({ manager: 'any', unit: 'a@.service', name, Install }),
    new DropInFile({ manager: 'any', unit: 'a-@.service', name, Install }),
    // An instance, such as the one of the root folder.
    new DropInFile({ manager: 'any', unit: 'a@-.service', name, Install }),
    // The root folder and the root slice, and no prefix.
    new DropInFile({ manager: 'any', unit: '-.mount', name, Install }),
    new DropInFile({ manager: 'any', unit: '-.slice', name, Install }),
  ];
  const refused = [
    // @ts-expect-error `systemctl enable` reads no [Install] of a type.
    () => new DropInFile({ manager: 'any', unit: 'service', name, Install }),
    () =>
      // @ts-expect-error The prefix of `foo-bar.service`.
      new DropInFile({ manager: 'any', unit: 'foo-.service', name, Install }),
    () =>
      // @ts-expect-error The same with a dash before it.
      new DropInFile({ manager: 'any', unit: 'a-foo-.timer', name, Install }),
  ];

  assert.equal(text, '[Install]\nWantedBy=basic.target\n');
  for (const file of taken) assert.equal(file.text, text);
  for (const call of refused) assert.throws(call, RangeError);
});

void test('DefaultInstance compiles only in a drop-in for a template', () => {
  const Install = { DefaultInstance: 'main' };
  const { text } = new DropInFile({
    manager: 'any',
    unit: 'a@.service',
    name,
    Install,
  });
  const refused = [
    // @ts-expect-error systemd ignores it in a unit that is no template.
    () => new DropInFile({ manager: 'any', unit: 'a.service', name, Install }),
    () =>
      // @ts-expect-error The same for one instance.
      new DropInFile({ manager: 'any', unit: 'a@b.service', name, Install }),
  ];

  assert.equal(text, '[Install]\nDefaultInstance=main\n');
  for (const call of refused) assert.throws(call, RangeError);
});

/** The names of a wide type, which the types cannot tell apart. */
const WIDE: { unit: ServiceName; installs: boolean; template: boolean }[] = [
  { unit: 'foo-bar.service', installs: true, template: false },
  { unit: 'foo@.service', installs: true, template: true },
  { unit: 'foo-@.service', installs: true, template: true },
  { unit: 'foo@-.service', installs: true, template: false },
  { unit: 'foo@b@.service', installs: true, template: false },
  { unit: 'foo-.service', installs: false, template: false },
];

void test.each(WIDE, ({ unit, installs, template }) =>
  test(`a drop-in for ${unit} with a wide type ${installs ? 'takes' : 'refuses'} [Install], and ${template ? 'takes' : 'refuses'} DefaultInstance`, () => {
    const install = () =>
      new DropInFile({
        manager: 'any',
        unit,
        name,
        Install: { WantedBy: ['basic.target'] },
      }).text;
    // Each type of a name but the one of a template refuses the key itself.
    const Install: object = { DefaultInstance: 'secret' };
    const instance = () =>
      new DropInFile({ manager: 'any', unit, name, Install }).text;

    if (installs) assert.equal(install(), '[Install]\nWantedBy=basic.target\n');
    else assert.throws(install, { name: 'RangeError', message: /^Install: / });
    if (template)
      assert.equal(instance(), '[Install]\nDefaultInstance=secret\n');
    else
      assert.throws(instance, {
        name: 'RangeError',
        message: installs
          ? 'DefaultInstance of [Install]: systemctl enable ignores it in a unit that is no template'
          : /^Install: /,
      });
  }),
);

void test('the numbers of a socket go back to "not set" with -1', () => {
  const { text } = new DropInFile({
    manager: 'any',
    unit: 'a.socket',
    name,
    Socket: { IPTTL: -1, Mark: -1, Priority: -1 },
  });

  assert.equal(text, '[Socket]\nIPTTL=-1\nMark=-1\nPriority=-1\n');
});

void test('a target takes no key that needs a failed state or a start limit, and takes OnFailure', () => {
  const target = { manager: 'any', unit: 'a.target', name } as const;
  const { text } = new DropInFile({
    ...target,
    Unit: { OnFailure: ['b.service'] },
  });
  const refused = () => [
    // @ts-expect-error A target has no start limit.
    new DropInFile({ ...target, Unit: { StartLimitBurst: 1 } }),
    // @ts-expect-error A target has no failed state.
    new DropInFile({ ...target, Unit: { FailureAction: 'exit' } }),
  ];

  assert.equal(text, '[Unit]\nOnFailure=b.service\n');
  assert.equal(typeof refused, 'function');
});

void test('a name that is no section does not compile, and is a RangeError that names it', () => {
  assert.throws(
    () =>
      new DropInFile({
        manager: 'any',
        unit: 'a.service',
        name,
        // @ts-expect-error systemd has no such section.
        Bogus: { A: 'secret' },
      }),
    { name: 'RangeError', message: 'systemd has no section [Bogus]' },
  );
});

void test('no member of a family has a reset, and a family has no value', () => {
  const service = { manager: 'any', unit: 'a.service', name } as const;
  const timer = { manager: 'any', unit: 'a.timer', name } as const;
  const path = { manager: 'any', unit: 'a.path', name } as const;
  const refused = () => [
    // @ts-expect-error A reset of it takes away each condition.
    new DropInFile({ ...service, Unit: { ConditionHost: RESET } }),
    // @ts-expect-error And of it each assert.
    new DropInFile({ ...service, Unit: { AssertHost: RESET } }),
    // @ts-expect-error `BindReadOnlyPaths` goes with it.
    new DropInFile({ ...service, Service: { BindPaths: RESET } }),
    // @ts-expect-error `LoadCredentialEncrypted` goes with it.
    new DropInFile({ ...service, Service: { LoadCredential: RESET } }),
    // @ts-expect-error `SetCredential` goes with it.
    new DropInFile({ ...service, Service: { SetCredentialEncrypted: RESET } }),
    // @ts-expect-error `IOSchedulingClass` goes with it.
    new DropInFile({ ...service, Service: { IOSchedulingPriority: RESET } }),
    // @ts-expect-error `CPUSchedulingPriority` goes with it.
    new DropInFile({ ...service, Service: { CPUSchedulingPolicy: RESET } }),
    // @ts-expect-error `RuntimeDirectoryMode` goes with it.
    new DropInFile({ ...service, Service: { RuntimeDirectory: RESET } }),
    // @ts-expect-error `OnBootSec` goes with it.
    new DropInFile({ ...timer, Timer: { OnCalendar: RESET } }),
    // @ts-expect-error `OnCalendar` goes with it.
    new DropInFile({ ...timer, Timer: { OnUnitInactiveSec: RESET } }),
    // @ts-expect-error Each other path goes with it.
    new DropInFile({ ...path, Path: { DirectoryNotEmpty: RESET } }),
  ];

  assert.equal(typeof refused, 'function');
  assert.throws(
    // @ts-expect-error A service has no list of timers.
    () => new DropInFile({ ...service, Service: { Timers: RESET } }),
    { name: 'RangeError', message: '[Service] has no key Timers' },
  );
  assert.throws(
    // @ts-expect-error And none of paths.
    () => new DropInFile({ ...service, Service: { Paths: RESET } }),
    { name: 'RangeError', message: '[Service] has no key Paths' },
  );
  assert.throws(
    () =>
      new DropInFile({
        ...timer,
        // @ts-expect-error The conditions of a timer are in [Unit].
        Timer: { Conditions: { reset: true, then: [true] } },
      }),
    { name: 'RangeError', message: '[Timer] has no key Conditions' },
  );
  assert.throws(
    // @ts-expect-error The values are in the member keys.
    () => new DropInFile({ ...path, Path: { Paths: ['/a'] } }),
    RangeError,
  );
  assert.throws(
    () =>
      new DropInFile({
        ...path,
        // @ts-expect-error The same for the value after a reset.
        Path: { Paths: { reset: true, then: ['/a'] } },
      }),
    RangeError,
  );
});

void test('a key with one value, whose empty value is not its default, has no reset, also with a value after it', () => {
  const service = { manager: 'any', unit: 'a.service', name } as const;
  const size = { reset: true, then: '1G' } as const;
  const refused = () => [
    // @ts-expect-error `StartupMemoryMax: '1G'` says the same.
    new DropInFile({ ...service, Service: { StartupMemoryMax: size } }),
    // @ts-expect-error The same for `MemoryHigh` while the machine starts.
    new DropInFile({ ...service, Service: { StartupMemoryHigh: size } }),
    // @ts-expect-error The same for `MemoryLow` then.
    new DropInFile({ ...service, Service: { StartupMemoryLow: size } }),
    // @ts-expect-error The same for `MemorySwapMax` then.
    new DropInFile({ ...service, Service: { StartupMemorySwapMax: size } }),
    // @ts-expect-error The same for `MemoryZSwapMax` then.
    new DropInFile({ ...service, Service: { StartupMemoryZSwapMax: size } }),
    // @ts-expect-error The value alone says the same as with a reset.
    new DropInFile({ ...service, Service: { MemoryLow: size } }),
    // @ts-expect-error The value alone says the same as with a reset.
    new DropInFile({ ...service, Service: { MemoryMin: size } }),
    new DropInFile({
      ...service,
      // @ts-expect-error The value alone says the same as with a reset.
      Service: { OOMScoreAdjust: { reset: true, then: 5 } },
    }),
    new DropInFile({
      ...service,
      // @ts-expect-error The value alone says the same as with a reset.
      Service: { TimeoutAbortSec: { reset: true, then: 5 } },
    }),
    // @ts-expect-error No limit while the machine starts, in place of `MemoryMax`.
    new DropInFile({ ...service, Service: { StartupMemoryMax: RESET } }),
  ];

  assert.equal(typeof refused, 'function');
  assert.equal(
    new DropInFile({ ...service, Service: { StartupMemoryMax: '1G' } }).text,
    '[Service]\nStartupMemoryMax=1G\n',
  );
});
