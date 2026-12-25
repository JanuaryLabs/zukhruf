import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DropInFile } from './drop-in-file.ts';
import { ServiceFile, type ServiceSection } from './service-file.ts';
import type { ServiceName } from './service.ts';
import {
  DEBIAN,
  DISTRIBUTIONS,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';
import {
  type FiniteTimeSpan,
  type TimeSpan,
  TimeSpanExpression,
  specified,
} from './values.ts';

const TRUE = ['/bin/true'] as const;

function service(name: ServiceName, Service: ServiceSection<'any'>) {
  return new ServiceFile({ manager: 'any', name, Service });
}
function systemService(name: ServiceName, Service: ServiceSection<'system'>) {
  return new ServiceFile({ manager: 'system', name, Service });
}

void test('a service file has the name, the manager and the text of its definition', () => {
  const file = new ServiceFile({
    manager: 'system',
    name: 'com.example.worker@.service',
    Install: { DefaultInstance: 'main', WantedBy: ['multi-user.target'] },
    Service: {
      User: 'worker',
      Type: 'exec',
      Restart: 'always',
      RestartSteps: 5,
      RestartMaxDelaySec: '1min',
      ExecStart: ['/srv/worker', '--queue', specified`%i`],
    },
    Unit: { Description: 'Worker', After: ['db.service'] },
  });

  assert.equal(file.name, 'com.example.worker@.service');
  assert.equal(file.manager, 'system');
  assert.equal(
    file.text,
    `[Unit]
After=db.service
Description=Worker

[Service]
ExecStart="/srv/worker" "--queue" "%i"
Restart=always
RestartMaxDelaySec=1min
RestartSteps=5
Type=exec
User=worker

[Install]
DefaultInstance=main
WantedBy=multi-user.target
`,
  );
});

void test('the order of the keys changes no byte', () => {
  const one = service('a.service', {
    Type: 'simple',
    ExecStart: TRUE,
    UMask: 0o77,
  });
  const other = service('a.service', {
    UMask: 0o77,
    ExecStart: TRUE,
    Type: 'simple',
  });

  assert.equal(one.text, other.text);
});

void test('a service that runs on has one command, and a oneshot service has a line for each of its commands', () => {
  const words = service('a.service', {
    Type: 'notify',
    ExecStart: ['/bin/a', 'b'],
  });
  const prefixed = service('a.service', {
    Type: 'forking',
    ExecStart: { ignoreFailure: true, command: ['/bin/a', 'b'] },
  });
  const oneshot = service('a.service', {
    Type: 'oneshot',
    ExecStart: [['/bin/a', 'b'], { ignoreFailure: true, command: ['/bin/c'] }],
  });

  assert.equal(words.text, '[Service]\nExecStart="/bin/a" "b"\nType=notify\n');
  assert.equal(
    prefixed.text,
    '[Service]\nExecStart=-"/bin/a" "b"\nType=forking\n',
  );
  assert.equal(
    oneshot.text,
    '[Service]\nExecStart="/bin/a" "b"\nExecStart=-"/bin/c"\nType=oneshot\n',
  );
});

/** Each is `loaded` for systemd 263 and 259 under this name. */
const NAMES: ServiceName[] = [
  'a.service',
  'a@.service',
  'a@b.service',
  'a@b@c.service',
  'a\\x20b.service',
  '-a.service',
  '.a.service',
  'a:b_c-d.service',
  `${'l'.repeat(247)}.service`,
];

void test.each(NAMES, (name) =>
  test(`a service file can have the name ${name}`, () => {
    assert.equal(service(name, { Type: 'exec', ExecStart: TRUE }).name, name);
  }),
);

/** systemd loads none of them. */
const WRONG_NAMES: ServiceName[] = [
  '.service',
  '@.service',
  '@a.service',
  'a b.service',
  'é.service',
  'a%b.service',
  'a+b.service',
  'a/b.service',
  'a\n.service',
  `${'l'.repeat(248)}.service`,
];

void test.each(WRONG_NAMES, (name) =>
  test(`${JSON.stringify(name)} is a RangeError, because systemd has no such name`, () => {
    assert.throws(
      () => service(name, { Type: 'exec', ExecStart: TRUE }),
      RangeError,
    );
  }),
);

void test('the name of another unit type is a RangeError', () => {
  assert.throws(
    () =>
      new ServiceFile({
        manager: 'any',
        // @ts-expect-error A service file has the name of a service.
        name: 'a.timer',
        Service: { Type: 'exec', ExecStart: TRUE },
      }),
    RangeError,
  );
});

/** Each shape that the types allow. */
const TAKEN = [
  service('oneshot.service', { Type: 'oneshot', ExecStart: [TRUE, TRUE] }),
  service('stop.service', {
    Type: 'oneshot',
    ExecStop: [TRUE],
    RemainAfterExit: true,
  }),
  new ServiceFile({
    manager: 'any',
    name: 'action.service',
    Unit: { SuccessAction: 'exit' },
    Service: { Type: 'oneshot' },
  }),
  new ServiceFile({
    manager: 'system',
    name: 'reboot.service',
    Unit: { SuccessAction: 'reboot' },
    Service: { Type: 'oneshot', ExecStop: [TRUE] },
  }),
  ...(['on-failure', 'on-abnormal', 'on-watchdog', 'on-abort'] as const).map(
    (Restart) =>
      service(`oneshot-${Restart}.service`, {
        Type: 'oneshot',
        ExecStart: [TRUE],
        Restart,
      }),
  ),
  ...(['simple', 'exec', 'notify', 'notify-reload', 'idle'] as const).map(
    (Type) =>
      service(`${Type}.service`, {
        Type,
        ExecStart: TRUE,
        Restart: 'always',
        ExitType: 'cgroup',
        RuntimeMaxSec: 5,
        RuntimeRandomizedExtraSec: 5,
        PrivatePIDs: true,
        PIDFile: `/run/${Type}.pid`,
        BusName: `com.example.${Type}`,
      }),
  ),
  service('oneshot-names.service', {
    Type: 'oneshot',
    ExecStart: [TRUE],
    PIDFile: '/run/oneshot.pid',
    BusName: 'com.example.oneshot',
  }),
  service('no-limit.service', {
    Type: 'exec',
    ExecStart: TRUE,
    RuntimeMaxSec: 'infinity',
  }),
  service('forking.service', {
    Type: 'forking',
    ExecStart: TRUE,
    PIDFile: '/run/a.pid',
    PrivatePIDs: false,
  }),
  service('guess.service', {
    Type: 'forking',
    ExecStart: TRUE,
    GuessMainPID: false,
  }),
  service('reload-signal.service', {
    Type: 'notify-reload',
    ExecStart: TRUE,
    ReloadSignal: 'SIGUSR1',
  }),
  service('dbus.service', {
    Type: 'dbus',
    ExecStart: TRUE,
    BusName: 'com.example.a',
  }),
  service('pairs.service', {
    Type: 'exec',
    ExecStart: TRUE,
    RestartSteps: 5,
    RestartMaxDelaySec: '1min',
    USBFunctionDescriptors: '/a',
    USBFunctionStrings: '/b',
  }),
  ...(['control-group', 'mixed'] as const).map((KillMode) =>
    systemService(`pam-${KillMode}.service`, {
      Type: 'exec',
      ExecStart: TRUE,
      PAMName: 'login',
      User: 'daemon',
      PrivatePIDs: false,
      KillMode,
    }),
  ),
  service('pam-alone.service', {
    Type: 'exec',
    ExecStart: TRUE,
    PAMName: 'login',
  }),
  service('kill-process.service', {
    Type: 'exec',
    ExecStart: TRUE,
    KillMode: 'process',
    WorkingDirectory: '~',
  }),
  systemService('dynamic.service', {
    Type: 'exec',
    ExecStart: TRUE,
    DynamicUser: true,
    PrivateUsers: 'self',
    WorkingDirectory: '/',
  }),
  systemService('user-namespace.service', {
    Type: 'exec',
    ExecStart: TRUE,
    UserNamespacePath: '/run/user-namespace',
    PrivateUsers: false,
  }),
];

const GUESS_ACTION = {
  manager: 'any',
  name: 'guess-action-variable.service',
  Unit: { SuccessAction: 'exit' },
  Service: { Type: 'oneshot', GuessMainPID: false },
} as const;

const SIGNAL_FORKING = {
  Type: 'forking',
  ExecStart: TRUE,
  ReloadSignal: 'SIGUSR1',
} as const;

const FILE_AND_DATA = {
  Type: 'exec',
  ExecStart: TRUE,
  StandardInput: { file: '/dev/null', data: [{ StandardInputText: 'a' }] },
} as const;

/** What does not compile, and systemd takes without a word, though its manual says that it does nothing. */
const SILENT = [
  ...(['simple', 'exec', 'notify', 'notify-reload', 'idle'] as const).map(
    (Type) =>
      // @ts-expect-error systemd.service(5): "This option is ignored unless Type=forking is set".
      service(`guess-${Type}.service`, {
        Type,
        ExecStart: TRUE,
        GuessMainPID: false,
      }),
  ),
  ...(['simple', 'exec', 'notify', 'idle'] as const).map((Type) =>
    service(`signal-${Type}.service`, {
      Type,
      ExecStart: TRUE,
      // @ts-expect-error systemd.service(5): "no effect unless Type=notify-reload is used".
      ReloadSignal: 'SIGUSR1',
    }),
  ),
  service('signal-forking.service', {
    Type: 'forking',
    ExecStart: TRUE,
    // @ts-expect-error The same for a forking service.
    ReloadSignal: 'SIGUSR1',
  }),
  // @ts-expect-error The same for keys that come from a variable.
  service('signal-forking-variable.service', SIGNAL_FORKING),
  // @ts-expect-error The same for one with a name on the bus.
  service('guess-dbus.service', {
    Type: 'dbus',
    ExecStart: TRUE,
    BusName: 'com.example.b',
    GuessMainPID: false,
  }),
  // @ts-expect-error The same for one that ends.
  service('guess-oneshot.service', {
    Type: 'oneshot',
    ExecStart: [TRUE],
    GuessMainPID: false,
  }),
  new ServiceFile({
    manager: 'any',
    name: 'guess-action.service',
    Unit: { SuccessAction: 'exit' },
    // @ts-expect-error The same for one with no program.
    Service: { Type: 'oneshot', GuessMainPID: false },
  }),
  // @ts-expect-error The same for keys that come from a variable.
  new ServiceFile(GUESS_ACTION),
  // @ts-expect-error The input is a file or data, also when they come from a variable. The text has only the data.
  service('input-variable.service', FILE_AND_DATA),
  // @ts-expect-error systemd.unit(5): "This option has no effect in non-template unit files."
  new ServiceFile({
    manager: 'any',
    name: 'instance.service',
    Service: { Type: 'exec', ExecStart: TRUE },
    Install: { WantedBy: ['basic.target'], DefaultInstance: 'main' },
  }),
];

/** What does not compile, and what systemd says about it. */
const REFUSED = [
  {
    // @ts-expect-error A service with no program needs a SuccessAction=.
    file: service('none.service', { Type: 'oneshot' }),
    says: 'Service has no ExecStart=, ExecStop=, or SuccessAction=. Refusing.',
  },
  {
    // @ts-expect-error The list has one or more.
    file: service('empty.service', { Type: 'oneshot', ExecStart: [] }),
    says: 'Service has no ExecStart=, ExecStop=, or SuccessAction=. Refusing.',
  },
  {
    // @ts-expect-error A [Unit] section alone is no action.
    file: new ServiceFile({
      manager: 'any',
      name: 'action-missing.service',
      Unit: { Description: 'No action' },
      Service: { Type: 'oneshot' },
    }),
    says: 'Service has no ExecStart=, ExecStop=, or SuccessAction=. Refusing.',
  },
  {
    // @ts-expect-error `none` is no action.
    file: new ServiceFile({
      manager: 'any',
      name: 'action-none.service',
      Unit: { SuccessAction: 'none' },
      Service: { Type: 'oneshot' },
    }),
    says: 'Service has no ExecStart=, ExecStop=, or SuccessAction=. Refusing.',
  },
  {
    // @ts-expect-error With only an ExecStop=, it must stay active.
    file: service('stop-only.service', { Type: 'oneshot', ExecStop: [TRUE] }),
    says: 'Service has no ExecStart= and no SuccessAction= settings and does not have RemainAfterExit=yes set. Refusing.',
  },
  {
    // @ts-expect-error A oneshot service does not start again after a success.
    file: service('always.service', {
      Type: 'oneshot',
      ExecStart: [TRUE],
      Restart: 'always',
    }),
    says: "Service has Restart= set to either always or on-success, which isn't allowed for Type=oneshot services. Refusing.",
  },
  {
    // @ts-expect-error The same for `on-success`.
    file: service('on-success.service', {
      Type: 'oneshot',
      ExecStart: [TRUE],
      Restart: 'on-success',
    }),
    says: "Service has Restart= set to either always or on-success, which isn't allowed for Type=oneshot services. Refusing.",
  },
  {
    // @ts-expect-error Its end is that of its main process.
    file: service('cgroup.service', {
      Type: 'oneshot',
      ExecStart: [TRUE],
      ExitType: 'cgroup',
    }),
    says: "Service has ExitType=cgroup set, which isn't allowed for Type=oneshot services. Refusing.",
  },
  {
    // @ts-expect-error A name on the bus is how it says that it is ready.
    file: service('no-bus.service', { Type: 'dbus', ExecStart: TRUE }),
    says: 'Service is of type D-Bus but no D-Bus service name has been specified. Refusing.',
  },
  {
    // @ts-expect-error systemd could not read the PID of the fork.
    file: service('pids.service', {
      Type: 'forking',
      ExecStart: TRUE,
      PrivatePIDs: true,
    }),
    says: 'Service of Type=forking does not support PrivatePIDs=yes. Refusing.',
  },
  {
    file: service('runtime.service', {
      Type: 'oneshot',
      ExecStart: [TRUE],
      // @ts-expect-error A oneshot service has a limit for its start, TimeoutStartSec=.
      RuntimeMaxSec: 5,
    }),
    says: 'RuntimeMaxSec= has no effect in combination with Type=oneshot. Ignoring.',
  },
  {
    // @ts-expect-error There is no time to add to.
    file: service('extra.service', {
      Type: 'exec',
      ExecStart: TRUE,
      RuntimeRandomizedExtraSec: 5,
    }),
    says: 'Service has RuntimeRandomizedExtraSec= setting, but no RuntimeMaxSec=. Ignoring.',
  },
  {
    // @ts-expect-error The steps lead to a longest delay.
    file: service('steps.service', {
      Type: 'exec',
      ExecStart: TRUE,
      RestartSteps: 5,
    }),
    says: 'Service has RestartSteps= but no RestartMaxDelaySec= setting. Ignoring.',
  },
  {
    // @ts-expect-error The other half of the pair.
    file: service('max-delay.service', {
      Type: 'exec',
      ExecStart: TRUE,
      RestartMaxDelaySec: 5,
    }),
    says: 'Service has RestartMaxDelaySec= but no RestartSteps= setting. Ignoring.',
  },
  {
    // @ts-expect-error A USB function has descriptors and strings.
    file: service('descriptors.service', {
      Type: 'exec',
      ExecStart: TRUE,
      USBFunctionDescriptors: '/a',
    }),
    says: 'Service has USBFunctionDescriptors= setting, but no USBFunctionStrings=. Ignoring.',
  },
  {
    // @ts-expect-error The other half of the pair.
    file: service('strings.service', {
      Type: 'exec',
      ExecStart: TRUE,
      USBFunctionStrings: '/a',
    }),
    says: 'Service has USBFunctionStrings= setting, but no USBFunctionDescriptors=. Ignoring.',
  },
  {
    // @ts-expect-error A dynamic user has no home folder.
    file: systemService('dynamic-home.service', {
      Type: 'exec',
      ExecStart: TRUE,
      DynamicUser: true,
      WorkingDirectory: '~',
    }),
    says: 'WorkingDirectory=~ is not allowed under DynamicUser=yes. Refusing.',
  },
  {
    // @ts-expect-error A stop must reach each process of a PAM session.
    file: systemService('pam-process.service', {
      Type: 'exec',
      ExecStart: TRUE,
      PAMName: 'login',
      KillMode: 'process',
    }),
    says: "Unit has PAM enabled. Kill mode must be set to 'control-group' or 'mixed'. Refusing.",
  },
];

const NO_MANAGED = [
  'Failed to parse PrivateUsers=managed, ignoring: Invalid argument',
];
const MANAGED =
  'PrivateUsers=managed may not be used in combination with User=/DynamicUser=/Group=/PAMName=. Refusing.';
const NAMESPACE =
  'PrivateUsers= may not be used with custom UserNamespacePath=. Refusing.';

/** What does not compile, what 263 says when it refuses the unit, and what 259 says when it loads it. */
const REFUSED_BY_263 = [
  {
    // @ts-expect-error A PAM session has the PIDs of the machine.
    file: systemService('pam-pids.service', {
      Type: 'exec',
      ExecStart: TRUE,
      PAMName: 'login',
      PrivatePIDs: true,
    }),
    says: 'PAM is not supported under PrivatePIDs=. Refusing.',
    older: [],
  },
  ...[
    // @ts-expect-error `managed` brings its own users.
    systemService('managed-user.service', {
      Type: 'exec',
      ExecStart: TRUE,
      PrivateUsers: 'managed',
      User: 'daemon',
    }),
    // @ts-expect-error And its own groups.
    systemService('managed-group.service', {
      Type: 'exec',
      ExecStart: TRUE,
      PrivateUsers: 'managed',
      Group: 'daemon',
    }),
    // @ts-expect-error A dynamic user is one more.
    systemService('managed-dynamic.service', {
      Type: 'exec',
      ExecStart: TRUE,
      PrivateUsers: 'managed',
      DynamicUser: true,
    }),
    // @ts-expect-error A PAM session is of a user.
    systemService('managed-pam.service', {
      Type: 'exec',
      ExecStart: TRUE,
      PrivateUsers: 'managed',
      PAMName: 'login',
    }),
  ].map((file) => ({ file, says: MANAGED, older: NO_MANAGED })),
  ...(['self', 'identity', 'full'] as const).map((PrivateUsers) => ({
    // @ts-expect-error A unit joins a user namespace or gets a new one.
    file: systemService(`namespace-${PrivateUsers}.service`, {
      Type: 'exec',
      ExecStart: TRUE,
      UserNamespacePath: '/run/user-namespace',
      PrivateUsers,
    }),
    says: NAMESPACE,
    older: [],
  })),
];

void test('PrivateUsers=managed is written where no key names a user', () => {
  const { text } = service('a.service', {
    Type: 'exec',
    ExecStart: TRUE,
    PrivateUsers: 'managed',
    DynamicUser: false,
  });

  assert.match(text, /^PrivateUsers=managed$/m);
});

const NO_EXTENSION =
  'Service uses RefreshOnReload=extensions, but has no extensions using vpick. Ignoring.';

/** RefreshOnReload= is newer than systemd 259. What 263 says about each. */
const REFRESHED = [
  ...(
    [
      true,
      false,
      ['extensions', 'credentials'],
      { deny: ['extensions'] },
      { deny: ['credentials', 'extensions'] },
    ] as const
  ).map((RefreshOnReload, index) => ({
    file: service(`refresh-${index}.service`, {
      Type: 'exec',
      ExecStart: TRUE,
      RefreshOnReload,
    }),
    says: [],
  })),
  {
    file: service('refresh-images.service', {
      Type: 'exec',
      ExecStart: TRUE,
      ExtensionImages: ['/srv/tools.raw.v'],
      RefreshOnReload: ['extensions'],
    }),
    says: [],
  },
  {
    file: service('refresh-directories.service', {
      Type: 'exec',
      ExecStart: TRUE,
      ExtensionDirectories: ['/srv/tools.v'],
      RefreshOnReload: { deny: ['credentials'] },
    }),
    says: [],
  },
  {
    file: service('refresh-credentials.service', {
      Type: 'exec',
      ExecStart: TRUE,
      RefreshOnReload: ['credentials'],
    }),
    says: [
      'Service has RefreshOnReload=credentials, but no credentials are in use. The credentials tree will be masked which blocks further refreshing. Continuing.',
    ],
  },
  {
    // @ts-expect-error There is no extension to refresh.
    file: service('refresh-none.service', {
      Type: 'exec',
      ExecStart: TRUE,
      RefreshOnReload: ['extensions'],
    }),
    says: [NO_EXTENSION],
  },
  {
    // @ts-expect-error All but the credentials is the extensions.
    file: service('refresh-deny.service', {
      Type: 'exec',
      ExecStart: TRUE,
      RefreshOnReload: { deny: ['credentials'] },
    }),
    says: [NO_EXTENSION],
  },
];

const INFINITE = new TimeSpanExpression('infinity', 2n ** 64n - 1n);

function backoff(
  RestartSec: TimeSpan,
  RestartMaxDelaySec: FiniteTimeSpan,
  name: ServiceName,
) {
  return service(name, {
    Type: 'exec',
    ExecStart: TRUE,
    RestartSec,
    RestartSteps: 5,
    RestartMaxDelaySec,
  });
}

const LOWERED =
  'RestartMaxDelaySec= has a value smaller than RestartSec=, resetting RestartSec= to RestartMaxDelaySec=.';

/** What systemd changes or ignores, and what it says about each. */
const REPORTED_TIMES = [
  {
    file: service('steps-0.service', {
      Type: 'exec',
      ExecStart: TRUE,
      RestartSteps: 0,
      RestartMaxDelaySec: 5,
    }),
    says: 'Service has RestartMaxDelaySec= but no RestartSteps= setting. Ignoring.',
  },
  {
    file: backoff(1, INFINITE, 'max-delay-infinite.service'),
    says: 'Service has RestartSteps= but no RestartMaxDelaySec= setting. Ignoring.',
  },
  { file: backoff(1, 0, 'max-delay-0.service'), says: LOWERED },
  { file: backoff('10s', '5s', 'restart-longer.service'), says: LOWERED },
  {
    file: service('runtime-infinite.service', {
      Type: 'exec',
      ExecStart: TRUE,
      RuntimeMaxSec: INFINITE,
      RuntimeRandomizedExtraSec: 5,
    }),
    says: 'Service has RuntimeRandomizedExtraSec= setting, but no RuntimeMaxSec=. Ignoring.',
  },
];

/** What the constructor refuses, and the same keys as text. systemd says nothing about them. */
const SILENT_TIMES = [
  {
    name: 'restart-0.service',
    first: 0,
    message:
      'RestartSec of [Service]: systemd ignores RestartSteps and RestartMaxDelaySec when it is 0',
    keys: 'RestartSec=0\nRestartSteps=5\nRestartMaxDelaySec=5s',
  },
  {
    name: 'restart-equal.service',
    first: 5,
    message:
      'RestartSec of [Service]: systemd ignores RestartSteps when it is equal to RestartMaxDelaySec',
    keys: 'RestartSec=5s\nRestartSteps=5\nRestartMaxDelaySec=5s',
  },
];

void test.each(SILENT_TIMES, ({ name, first, message }) =>
  test(`the times of ${name} are a RangeError that names the key, also in a drop-in`, () => {
    const keys = { RestartSec: first, RestartMaxDelaySec: '5s' } as const;

    assert.throws(() => backoff(first, '5s', 'a.service'), {
      name: 'RangeError',
      message,
    });
    assert.throws(
      () =>
        new DropInFile({
          manager: 'any',
          unit: 'a.service',
          name: '1.conf',
          Service: keys,
        }),
      { name: 'RangeError', message },
    );
  }),
);

void test('the word `infinity` does not compile where systemd ignores it', () => {
  const refused = () => [
    service('a.service', {
      Type: 'exec',
      ExecStart: TRUE,
      RestartSec: 1,
      RestartSteps: 5,
      // @ts-expect-error The steps lead to a longest delay.
      RestartMaxDelaySec: 'infinity',
    }),
    service('a.service', {
      Type: 'exec',
      ExecStart: TRUE,
      // @ts-expect-error There is no time to add to.
      RuntimeMaxSec: 'infinity',
      RuntimeRandomizedExtraSec: 5,
    }),
    service('a.service', {
      Type: 'exec',
      ExecStart: TRUE,
      // @ts-expect-error A random delay has an end.
      RestartRandomizedDelaySec: 'infinity',
    }),
  ];

  assert.equal(typeof refused, 'function');
});

void test('a number with a leading 0, which systemd reads as octal, does not compile for a signal and a nice level', () => {
  const Service = { Type: 'exec', ExecStart: TRUE } as const;
  const { text } = service('a.service', {
    ...Service,
    KillSignal: 'RTMIN+30',
    LimitNICE: '+19',
  });
  const refused = () => [
    // @ts-expect-error systemd reads the signal 34 + 8.
    service('a.service', { ...Service, KillSignal: 'RTMIN+010' }),
    // @ts-expect-error systemd reads the signal 64 - 8.
    service('a.service', { ...Service, KillSignal: 'RTMAX-010' }),
    // @ts-expect-error systemd reads the nice level 8.
    service('a.service', { ...Service, LimitNICE: '+010' }),
  ];

  assert.match(text, /^KillSignal=RTMIN\+30\nLimitNICE=\+19$/m);
  assert.equal(typeof refused, 'function');
});

/** systemd reads one time in both. */
const EQUAL: { first: TimeSpan; longest: FiniteTimeSpan }[] = [
  { first: 60, longest: '1min' },
  { first: '0.07min', longest: '4.2s' },
  { first: '.5s', longest: '500ms' },
  { first: '0.0000015s', longest: '1us' },
  { first: '+5s', longest: '05s' },
  { first: 5, longest: new TimeSpanExpression('4s 1000ms', 5_000_000n) },
];

void test.each(EQUAL, ({ first, longest }, index) =>
  test(`a RestartSec that is equal to RestartMaxDelaySec is a RangeError (${index})`, () => {
    assert.throws(
      () => backoff(first, longest, 'a.service'),
      /^RangeError: RestartSec of \[Service\]: systemd ignores RestartSteps when it is equal/,
    );
  }),
);

/** systemd reads a longer time in the second, or takes no such number. */
const WRITTEN: {
  first: TimeSpan;
  longest: FiniteTimeSpan;
  written: [string, string];
}[] = [
  { first: 59, longest: '1min', written: ['1min', '59s'] },
  { first: '4199999us', longest: '0.07min', written: ['0.07min', '4199999us'] },
  { first: '.5s', longest: '500001us', written: ['500001us', '.5s'] },
  { first: '0.0000015s', longest: '2us', written: ['2us', '0.0000015s'] },
  { first: '+5s', longest: '06s', written: ['06s', '+5s'] },
  { first: '4w', longest: '1month', written: ['1month', '4w'] },
  { first: '1e3s', longest: '5s', written: ['5s', '1e3s'] },
  { first: '5s', longest: '1e0s', written: ['1e0s', '5s'] },
];

void test.each(WRITTEN, ({ first, longest, written }) =>
  test(`RestartMaxDelaySec and RestartSec are written as ${written.join(' and ')}`, () => {
    const { text } = backoff(first, longest, 'a.service');

    const [longestText, firstText] = written;
    assert.equal(
      text,
      `[Service]
ExecStart="/bin/true"
RestartMaxDelaySec=${longestText}
RestartSec=${firstText}
RestartSteps=5
Type=exec
`,
    );
  }),
);

void test('a RestartMaxDelaySec with no RestartSec is written, because the manager has the first delay', () => {
  const { text } = service('a.service', {
    Type: 'exec',
    ExecStart: TRUE,
    RestartSteps: 5,
    RestartMaxDelaySec: '50ms',
  });

  assert.match(text, /^RestartMaxDelaySec=50ms$/m);
});

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} loads each service that compiles, and refuses, changes or ignores what does not`, async (t) => {
    // Arrange
    const newer = (text: string, key: string, says: readonly string[]) => {
      if (distribution === DEBIAN) return says;
      const line = text
        .split('\n')
        .findIndex((written) => written.startsWith(`${key}=`));
      return [
        `${line + 1}: Unknown key '${key}' in section [Service], ignoring.`,
      ];
    };
    const withKeys = (keys: string) =>
      `[Service]\nType=exec\nExecStart=/bin/true\n${keys}\n`;
    const random = withKeys('RestartRandomizedDelaySec=infinity');
    const loaded = [
      ...[...TAKEN, ...SILENT].map(({ name, text }) => ({
        name,
        text,
        says: [],
      })),
      ...REFRESHED.map(({ file: { name, text }, says }) => ({
        name,
        text,
        says: newer(text, 'RefreshOnReload', says),
      })),
      ...REPORTED_TIMES.map(({ file: { name, text }, says }) => ({
        name,
        text,
        says: [says],
      })),
      ...SILENT_TIMES.map(({ name, keys }) => ({
        name,
        text: withKeys(keys),
        says: [],
      })),
      {
        name: 'random-infinite.service',
        text: random,
        says: newer(random, 'RestartRandomizedDelaySec', [
          'RestartRandomizedDelaySec= cannot be infinity, ignoring.',
        ]),
      },
    ];
    const byVersion = REFUSED_BY_263.map(
      ({ file: { name, text }, says, older }) => ({
        name,
        text,
        ...(distribution === DEBIAN
          ? { says: [says], state: 'bad-setting' }
          : {
              says: older.map(
                (message) =>
                  `${text.split('\n').indexOf('PrivateUsers=managed') + 1}: ${message}`,
              ),
              state: 'loaded',
            }),
      }),
    );
    const files = [...loaded, ...REFUSED.map(({ file }) => file), ...byVersion];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, files);

    // Act
    const answers = await verdicts(machine, files);

    // Assert
    assert.deepEqual(answers, [
      ...loaded.map(({ name, says }) => ({ name, says, state: 'loaded' })),
      ...REFUSED.map(({ file: { name }, says }) => ({
        name,
        says: [says],
        state: says.endsWith('Refusing.') ? 'bad-setting' : 'loaded',
      })),
      ...byVersion.map(({ name, says, state }) => ({ name, says, state })),
    ]);
  }),
);

void test('a service that runs on does not compile with no command, or with two', () => {
  const refused = [
    () =>
      // @ts-expect-error systemd: "Service has no ExecStart= setting, which is only allowed for Type=oneshot services."
      service('a.service', { Type: 'exec' }),
    () =>
      // @ts-expect-error systemd: "Service has more than one ExecStart= setting, which is only allowed for Type=oneshot services."
      service('a.service', { Type: 'exec', ExecStart: [TRUE, TRUE] }),
  ];

  assert.equal(refused.length, 2);
});

void test('a name that is no section does not compile, and is a RangeError that names it', () => {
  assert.throws(
    () =>
      new ServiceFile({
        manager: 'any',
        name: 'a.service',
        Service: { Type: 'exec', ExecStart: TRUE },
        // @ts-expect-error systemd has no such section.
        Bogus: { A: 'secret' },
      }),
    { name: 'RangeError', message: 'systemd has no section [Bogus]' },
  );
});

void test('a file for any manager does not compile with what only the system manager does', () => {
  const refused = () => [
    service('a.service', {
      Type: 'exec',
      ExecStart: TRUE,
      // @ts-expect-error A user manager takes the key and cannot do it.
      User: 'nobody',
    }),
    new ServiceFile({
      manager: 'any',
      name: 'a.service',
      // @ts-expect-error A user manager refuses the unit.
      Unit: { SuccessAction: 'reboot' },
      Service: { Type: 'oneshot' },
    }),
    new ServiceFile({
      manager: 'any',
      name: 'a.service',
      Service: { Type: 'exec', ExecStart: TRUE },
      // @ts-expect-error A section with no target installs nothing.
      Install: { DefaultInstance: 'main' },
    }),
  ];

  assert.equal(typeof refused, 'function');
});
