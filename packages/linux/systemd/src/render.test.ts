import assert from 'node:assert/strict';

import { z } from 'zod';

import { test } from '@zukhruf/parameterized-test';

import {
  type Kind,
  type KindValues,
  SECTIONS,
  UNESCAPED,
} from './directives.generated.ts';
import { instanceName } from './names.ts';
import { render } from './render.ts';
import { DISTRIBUTIONS, ROOT, startMachine } from './testing/machine.ts';
import { type Specified, TimeSpanExpression, specified } from './values.ts';

void test('a service file has its sections in one order, its keys by name, and a line for each value of a list', () => {
  const text = render({
    Install: { WantedBy: ['default.target'], DefaultInstance: 'main' },
    Service: {
      Type: 'exec',
      ExecStart: [
        [
          '/home/me/bin/worker',
          '--queue',
          specified`%i`,
          '5$ 100%',
          { variable: 'TOKEN' },
        ],
      ],
      ExecStopPost: [
        {
          ignoreFailure: true,
          command: ['/home/me/bin/clean', specified`%t/worker-%i.sock`],
        },
      ],
      Environment: { HOME: '/home/me', RATE: '100%' },
      EnvironmentFile: [{ path: '/home/me/worker.env', ignoreMissing: true }],
      ReadWritePaths: ['/home/me/my data', '/srv'],
      RestartMaxDelaySec: 60,
      StandardOutput: { append: '/home/me/worker.log' },
      UMask: 0o077,
    },
    Unit: {
      Description: specified`Worker %i`,
      After: ['db.service', 'x.socket'],
    },
  });

  assert.equal(
    text,
    `[Unit]
After=db.service x.socket
Description=Worker %i

[Service]
Environment="HOME=/home/me" "RATE=100%%"
EnvironmentFile=-/home/me/worker.env
ExecStart="/home/me/bin/worker" "--queue" "%i" "5$$ 100%%" "\${TOKEN}"
ExecStopPost=-"/home/me/bin/clean" "%t/worker-%i.sock"
ReadWritePaths="/home/me/my data" /srv
RestartMaxDelaySec=60s
StandardOutput=append:/home/me/worker.log
Type=exec
UMask=0077

[Install]
DefaultInstance=main
WantedBy=default.target
`,
  );
});

void test('the order of the keys changes no byte', () => {
  const Unit = { Description: 'a', After: ['b.service'] };

  assert.equal(
    render({ Unit: Object.fromEntries(Object.entries(Unit).toReversed()) }),
    render({ Unit }),
  );
});

void test('the lines of a list with more than one directive stay in its order, at the place of its key', () => {
  assert.equal(
    render({
      Socket: {
        SocketMode: 0o600,
        StandardOutput: 'journal',
        StandardInput: {
          data: [
            { StandardInputText: 'a' },
            { StandardInputData: new Uint8Array([100]) },
            { StandardInputText: 'b' },
          ],
        },
        Listen: [
          { ListenStream: '/run/s' },
          { ListenFIFO: '/run/f' },
          { ListenDatagram: '/run/d' },
          { ListenStream: 80 },
        ],
        KeepAlive: true,
        MaxConnections: 5,
      },
    }),
    `[Socket]
KeepAlive=true
ListenStream=/run/s
ListenFIFO=/run/f
ListenDatagram=/run/d
ListenStream=80
MaxConnections=5
SocketMode=0600
StandardInput=data
StandardInputText=a
StandardInputData=ZA==
StandardInputText=b
StandardOutput=journal
`,
  );
});

void test('DefaultInstance is written before Also, also when it is given after it', () => {
  const text = render({
    Install: { Also: [specified`x@%i.service`], DefaultInstance: 'main' },
  });

  assert.deepEqual(text.match(/^\w+(?==)/gm), ['DefaultInstance', 'Also']);
});

void test('a list or a record with no member gives no line, and a unit with no key is no mask', () => {
  assert.equal(
    render({ Service: { Environment: {}, RootImageOptions: {} } }),
    '[Service]\n',
  );
  assert.equal(render({}), '[Unit]\n');
});

void test('every reset of a section is written before its first value', () => {
  assert.equal(
    render({
      Unit: {
        ConditionHost: ['a'],
        Conditions: { reset: true },
        Documentation: { reset: true, then: ['man:b'] },
      },
      Service: {
        Environment: { reset: 'a variable' },
        StandardInput: {
          reset: true,
          then: { data: [{ StandardInputText: 'a' }] },
        },
        SetCredential: { a: 'b' },
        SetCredentials: { reset: true },
      },
      Socket: {
        Backlog: 5,
        Listen: { reset: true, then: [{ ListenFIFO: '/f' }] },
      },
      Timer: { OnBootSec: [5], Timers: { reset: true } },
    }),
    `[Unit]
ConditionPathExists=
Documentation=
ConditionHost=a
Documentation=man:b

[Service]
SetCredential=
StandardInputData=
Environment="reset=a variable"
SetCredential=a:b
StandardInput=data
StandardInputText=a

[Socket]
ListenStream=
Backlog=5
ListenFIFO=/f

[Timer]
OnCalendar=
OnBootSec=5s
`,
  );
  assert.throws(() => render({ Timer: { OnTuesday: { reset: true } } }), {
    name: 'RangeError',
    message: '[Timer] has no key OnTuesday',
  });
});

void test('Bogus, which is no section, is a RangeError that names it and not its value', () => {
  const sections = { Unit: { Description: 'a' }, Bogus: { A: 'secret' } };

  assert.throws(() => render(sections), {
    name: 'RangeError',
    message: 'systemd has no section [Bogus]',
  });
});

interface Refused {
  what: string;
  key: string;
  value: unknown;
  section?: keyof typeof SECTIONS;
  /** The key that holds the line of `key`. */
  given?: string;
  /** The other keys of the section. */
  beside?: object;
}
/** For each key that systemd writes for the process that starts the service with no escape, a value with the text. */
const UNESCAPED_VALUES: Record<string, (text: Specified) => unknown> = {
  IPCNamespacePath: (text) => text,
  LoadCredential: (path) => ['a', { id: 'id', path }],
  LoadCredentialEncrypted: (path) => [{ id: 'id', path }],
  LogExtraFields: (text) => ({ A: 'secret', B: text }),
  NetworkNamespacePath: (text) => text,
  PAMName: (text) => text,
  RootVerity: (text) => text,
  StandardError: (truncate) => ({ truncate }),
  StandardInput: (file) => ({ file }),
  StandardOutput: (append) => ({ append }),
  SyslogIdentifier: (text) => text,
  TTYPath: (text) => text,
  TemporaryFileSystem: (path) => ['/a', path, { path, options: 'ro' }],
  UserNamespacePath: (text) => text,
  UtmpIdentifier: (text) => text,
};

/** A value that systemd reads as another one, and does not say so, with the text that it would have. */
const CHANGED: Pick<Refused, 'section' | 'key' | 'value'>[] = [
  ...Object.entries({
    MemoryMax: [4096.9],
    LimitFSIZE: [
      { soft: 1.5, hard: 2.5 },
      { soft: 0, hard: '0.0001K' },
    ],
    IOReadBandwidthMax: [[{ device: '/dev/null', value: 1.5 }]],
    // 259 reads the last one as octal, and 263 reports it.
    StateDirectoryQuota: [1.5, '0.0001K', '010%'],
    // A size with a unit that is above 0 and below one byte.
    MemorySwapMax: ['0.0001K', '0.0001 K'],
    CPUAffinity: [['010-011']],
    AllowedCPUs: [['010-011']],
    NUMAMask: [['010-011']],
    SocketBindAllow: [[{ family: 'ipv4', protocol: 'tcp', ports: '010-011' }]],
    IPAddressAllow: [['10.0.0.0/010']],
    LimitCPU: ['0.1us'],
    TimerSlackNSec: ['0.5ns'],
    CPUQuota: ['010.5%'],
    // `systemd-analyze timespan` takes each, and more spellings than a plain text has.
    RestartSec: [
      '0.0000009s',
      ...['0.5us', '0.5usec', '0.5 us', '0.4us 0.4us'].map(
        (text) => new TimeSpanExpression(text, 0n),
      ),
    ],
    WatchdogSec: [new TimeSpanExpression('0.5usec', 0n)],
    IODeviceLatencyTargetSec: [[{ device: '/dev/null', value: '0.1us' }]],
    TimeoutSec: [0],
    TimeoutStartSec: ['0min'],
    TimeoutStopSec: ['0s'],
  }).flatMap(([key, values]) => values.map((value) => ({ key, value }))),
  { section: 'Unit', key: 'JobTimeoutSec', value: 0 },
  { section: 'Unit', key: 'JobRunningTimeoutSec', value: 0 },
  { section: 'Socket', key: 'ReceiveBuffer', value: 1.5 },
  { section: 'Socket', key: 'PipeSize', value: '0.0001K' },
  { section: 'Socket', key: 'MessageQueueMessageSize', value: 16.9 },
];

/** The same for an address, whose key is a line of `Listen`. */
const CHANGED_ADDRESSES: [line: string, address: string | Specified][] = [
  ['ListenStream', '127.0.0.1:010'],
  ['ListenStream', '[::1]:010'],
  ['ListenStream', '[::1]:010%lo'],
  ['ListenStream', specified`010`],
  ['ListenStream', 'vsock-stream:010:7000'],
  ['ListenDatagram', 'vsock:010:7000'],
  ['ListenNetlink', 'route 010'],
  ['ListenStream', specified`vsock-dgram:2:7000`],
  ['ListenStream', specified`vsock-seqpacket:2:7000`],
  ['ListenDatagram', specified`vsock-stream:2:7000`],
  ['ListenDatagram', specified`vsock-seqpacket:2:7000`],
];

/** "What systemd cannot write" of the design, and what else would say something else than it does. */
const REFUSED: Refused[] = [
  ...[';', '-x', '@x', ':x', '|x', '+x', '!x'].map((name) => ({
    what: `a search for the program ${JSON.stringify(name)}`,
    key: 'ExecStart',
    value: [[{ search: name }]],
  })),
  // systemd 259 runs the program of the first one, and 263 refuses the unit.
  ...[
    [['/opt/secret\uFFFE']],
    [['/bin/true', 'secret\uFFFE']],
    [['/bin/true', specified`secret\uFFFE`]],
    [{ command: ['/bin/true'], argv0: 'secret\uFFFE' }],
    [{ shell: 'plain', script: 'secret\uFFFE' }],
  ].map((value, index) => ({
    what: `command ${index} with a noncharacter, which systemctl then cannot show`,
    key: 'ExecStart',
    value,
  })),
  {
    what: 'a program whose specifiers begin with a prefix',
    key: 'ExecStart',
    value: [[specified`-%h/x`]],
  },
  {
    what: 'an argument with a NUL',
    key: 'ExecStart',
    value: [['/bin/true', 'secret\0']],
  },
  {
    what: 'an argument with half of a surrogate pair',
    key: 'ExecStart',
    value: [['/bin/true', 'secret\uD800']],
  },
  {
    what: 'a variable of a command with no name',
    key: 'ExecStart',
    value: [['/bin/true', { variable: 'A}B' }]],
  },
  ...['Environment', 'LogExtraFields'].map((key) => ({
    what: `a name of ${key} with a "="`,
    key,
    value: { 'A=B': 'secret' },
  })),
  ...['a\nexec-context-umask=0777', 'a\rb', '\n'].map((text) => ({
    what: `a field of the journal with ${JSON.stringify(text)}`,
    key: 'LogExtraFields',
    value: { A: `secret${text}` },
  })),
  ...Object.entries(UNESCAPED_VALUES).flatMap(([key, value]) =>
    [
      specified`/dev/%I`,
      specified`/a%Jb`,
      specified`/%i%P`,
      specified`/%%%f`,
    ].map((text) => ({
      what: `a value of ${key} with ${text.text}`,
      key,
      value: value(text),
    })),
  ),
  ...['"', '\n'].map((character) => ({
    what: `a path to bind with ${JSON.stringify(character)}`,
    key: 'BindPaths',
    value: [`/a${character}b`],
  })),
  {
    what: "the place of a bound path with a '\"'",
    key: 'BindReadOnlyPaths',
    value: [{ source: '/a', destination: '/a"b' }],
  },
  ...['"', "'"].flatMap((quote) => [
    {
      what: `an image with ${quote} in its path`,
      key: 'MountImages',
      value: [{ source: `/a${quote}b`, destination: '/m' }],
    },
    {
      what: `an image with ${quote} in its place`,
      key: 'MountImages',
      value: [{ source: '/a', destination: `/m${quote}b` }],
    },
    {
      what: `an extension image with ${quote} in its path`,
      key: 'ExtensionImages',
      value: [`/a${quote}b`],
    },
  ]),
  ...['a b', ' ro', 'ro ', 'a\tb', 'a\nb', 'a\x01b', 'a\x7Fb', String.raw`a\b`]
    .concat(String.raw`context=a\:b`, 'ro\\', '', 'ro:', ':ro')
    .concat('root:ro:usr:')
    .flatMap((options) => [
      {
        what: `an image with the options ${JSON.stringify(options)}`,
        key: 'MountImages',
        value: [{ source: '/a', destination: '/m', options: { usr: options } }],
      },
      {
        what: `an extension image with the options ${JSON.stringify(options)}`,
        key: 'ExtensionImages',
        value: [{ source: '/a', options: { usr: options } }],
      },
      {
        what: `the options ${JSON.stringify(options)} of the root image`,
        key: 'RootImageOptions',
        value: { usr: options },
      },
    ]),
  ...['ro:nosuid', 'ro:usr:rw', `a"b`, `a'b`].flatMap((options) => [
    {
      what: `an image with the options ${options} of a partition`,
      key: 'MountImages',
      value: [{ source: '/a', destination: '/m', options: { root: options } }],
    },
    {
      what: `an extension image with the options ${options} of a partition`,
      key: 'ExtensionImages',
      value: [{ source: '/a', options: { root: options } }],
    },
  ]),
  ...[{}, { options: {} }].map((options) => ({
    what: `an image with a space at the end of its place and ${JSON.stringify(options)}`,
    key: 'MountImages',
    value: [{ source: '/a', destination: '/m ', ...options }],
  })),
  ...['/a:b', '/a '].map((path) => ({
    what: `the extension image ${JSON.stringify(path)}`,
    key: 'ExtensionImages',
    value: [path],
  })),
  ...['/a:b', String.raw`/a\sb`, String.raw`/a\yb`, '/a\\', '/a ', '/a\t'].map(
    (path) => ({
      what: `the temporary file system ${JSON.stringify(path)}`,
      key: 'TemporaryFileSystem',
      value: [path],
    }),
  ),
  ...['/a:b', String.raw`/a\sb`].map((path) => ({
    what: `the temporary file system ${JSON.stringify(path)} with options`,
    key: 'TemporaryFileSystem',
    value: [{ path, options: 'ro' }],
  })),
  ...(
    [
      'RuntimeDirectory',
      'StateDirectory',
      'CacheDirectory',
      'LogsDirectory',
      'ConfigurationDirectory',
    ] as const
  ).map((key) => ({
    what: `a folder of ${key} with a '"'`,
    key,
    value: ['a"b'],
  })),
  {
    what: "the symlink of a folder with a '\"'",
    key: 'StateDirectory',
    value: [{ path: 'a', symlink: 'a"b' }],
  },
  ...['end\\', 'end\\\\\\'].map((text) => ({
    what: `a raw value that ends in ${text.slice(3)}`,
    key: 'SyslogIdentifier',
    value: text,
  })),
  ...[
    ...['', ' a', 'a ', '\ta', 'a\t'],
    ...['a\nUser=root', 'a\rUser=root', 'a\0b', '\uDC00'],
  ].map((text) => ({
    what: `the raw value ${JSON.stringify(text)}`,
    key: 'SyslogIdentifier',
    value: text,
  })),
  {
    what: 'an empty member of a list of words',
    key: 'ReadWritePaths',
    value: ['/a', ''],
  },
  {
    what: 'a path with a newline between words',
    key: 'ReadWritePaths',
    value: ['/a\nb'],
  },
  {
    what: 'the name of a unit with a space',
    section: 'Unit',
    key: 'After',
    value: ['a b.service'],
  },
  ...['/a b', String.raw`/a\b`].map((path) => ({
    what: `the credential in ${path}`,
    key: 'LoadCredential',
    value: [{ id: 'id', path }],
  })),
  ...['a b', String.raw`a\b`, 'a:b'].map((name) => ({
    what: `a credential with the name ${name}`,
    key: 'SetCredential',
    value: { [name]: 'secret' },
  })),
  ...['a b*', 'a.*:b c', String.raw`a.*:b\c`].map((glob) => ({
    what: `the credentials ${glob} to import`,
    key: 'ImportCredential',
    value: [glob],
  })),
  {
    what: 'input with no byte',
    key: 'StandardInputData',
    given: 'StandardInput',
    value: { data: [{ StandardInputData: new Uint8Array() }] },
  },
  {
    what: 'a text where a list belongs',
    section: 'Unit',
    key: 'After',
    value: 'secret.service',
  },
  {
    what: 'input whose data is no list',
    key: 'StandardInput',
    value: { data: 'secret' },
  },
  {
    what: 'an allowed pattern that begins with "~"',
    key: 'LogFilterPatterns',
    value: ['~x'],
  },
  {
    what: 'an allowed name that begins with "~"',
    key: 'RestrictNetworkInterfaces',
    value: ['~eth0'],
  },
  {
    what: 'two names in one',
    key: 'RestrictNetworkInterfaces',
    value: ['eth0 eth1'],
  },
  ...['!x', '|x'].map((value) => ({
    what: `a check of the text ${value}`,
    section: 'Unit' as const,
    key: 'ConditionHost',
    value: [value],
  })),
  {
    what: 'an attribute with "=" in its name',
    section: 'Socket',
    key: 'XAttrListen',
    value: { 'user.a=b': 'c' },
  },
  {
    what: 'each interface in one name',
    section: 'Socket',
    key: 'BindToDevice',
    value: '*',
  },
  ...[
    { RestartSec: 0, RestartMaxDelaySec: 5 },
    { RestartSec: '1min', RestartMaxDelaySec: 60 },
  ].map(({ RestartSec, ...given }) => ({
    what: `a first delay of ${RestartSec} that no step makes longer`,
    key: 'RestartSec',
    value: RestartSec,
    beside: given,
  })),
  ...['x-systemd.device-bound', 'discard,x-systemd.graceful-option=secret'].map(
    (value, index) => ({
      what: `option list ${index} of a swap with an option of a mount`,
      section: 'Swap' as const,
      key: 'Options',
      value,
    }),
  ),
  ...[0, -1].flatMap((value) =>
    (['MessageQueueMaxMessages', 'MessageQueueMessageSize'] as const).map(
      (key) => ({
        what: `${key} of ${value}`,
        section: 'Socket' as const,
        key,
        value,
      }),
    ),
  ),
  ...CHANGED.map((row) => ({
    ...row,
    what: `the value ${JSON.stringify(row.value instanceof TimeSpanExpression ? row.value.text : row.value)}, which systemd changes,`,
  })),
  ...['MemoryMax', 'TasksMax', 'ManagedOOMMemoryPressureLimit'].map((key) => ({
    what: `a ${key} of 010%, which 259 reads as octal,`,
    key,
    value: '010%',
  })),
  ...['Memory', 'CPU', 'IO'].flatMap((resource) =>
    [
      '0120%',
      '0120%/5min',
      'system.slice:0120%/1min',
      '01200‰',
      '012000‱',
      'system.slice:01200‰/1min',
    ].map((value) => ({
      what: `the check ${value}, which 259 reads as octal,`,
      section: 'Unit' as const,
      key: `Condition${resource}Pressure`,
      value: [value],
    })),
  ),
  ...[0.5, '0.0001K'].map((than) => ({
    what: `a check for ${than} of memory`,
    section: 'Unit' as const,
    key: 'ConditionMemory',
    value: [{ is: '>=', than }],
  })),
  ...['IPTTL', 'Mark', 'Priority'].map((key) => ({
    what: `a ${key} below -1, which systemd keeps and never applies,`,
    section: 'Socket' as const,
    key,
    value: -5,
  })),
  ...(['Service', 'Socket', 'Mount', 'Swap'] as const).flatMap((section) =>
    [
      ['PrivateNetwork', 'NetworkNamespacePath'] as const,
      ['PrivateIPC', 'IPCNamespacePath'] as const,
    ].map(([key, path]) => ({
      what: `${key} in [${section}] with a ${path}, which wins,`,
      section,
      key,
      value: true,
      beside: { [path]: '/run/secret' },
    })),
  ),
  { what: 'a key of another section', key: 'OnBootSec', value: [5] },
];

void test.each(
  REFUSED,
  ({ what, section = 'Service', key, given, value, beside }) =>
    test(`${what} is a RangeError that names ${key} and not the value`, () => {
      assert.throws(
        () => render({ [section]: { ...beside, [given ?? key]: value } }),
        (error) => {
          assert.ok(error instanceof RangeError, String(error));
          assert.ok(error.message.includes(key), error.message);
          assert.ok(!error.message.includes('secret'), error.message);
          return true;
        },
      );
    }),
);

void test.each(CHANGED_ADDRESSES, ([line, address]) =>
  test(`${line}=${typeof address === 'string' ? address : address.text}, which systemd changes, is a RangeError without the address`, () => {
    assert.throws(
      () => render({ Socket: { Listen: [{ [line]: address }] } }),
      (error) =>
        error instanceof RangeError &&
        error.message.startsWith('Listen') &&
        !/010|7000/.test(error.message),
    );
  }),
);

void test('MemoryMax=2.3G is written, because systemd takes it', () => {
  assert.equal(
    render({ Service: { MemoryMax: '2.3G' } }),
    '[Service]\nMemoryMax=2.3G\n',
  );
});

/** Each with something that a line of a unit file, a word, a variable or a specifier would take for its own. */
const HARD = [
  '',
  'a b',
  'two  spaces',
  ' lead',
  'trail ',
  '\t',
  'tab\tin',
  'new\nline',
  'car\rriage',
  '"',
  "'",
  `both"'q`,
  '\\',
  String.raw`back\slash`,
  'end\\',
  'end\\\\',
  String.raw`\n`,
  String.raw`\x41`,
  '%',
  '%h',
  '100%',
  '%%',
  '$',
  '$HOME',
  '${HOME}',
  '$$',
  'a$b',
  '5$',
  ';',
  'a;b',
  '#',
  '#x',
  '|x',
  '!x',
  '-x',
  '@x',
  ':x',
  '+x',
  '~x',
  '=',
  'A=b',
  '*',
  '[a]',
  'عربي',
  'é😀',
  '\u0085',
  '\u00A0',
  '\u0001\u001F\u007F',
  '\uFEFFbom',
  'x'.repeat(100_000),
];

/** Prints what systemd gave it: its words, the variables E0, E1 and so on, its stdin and its credentials. */
const DUMP = `
  import { readdirSync, readFileSync } from 'node:fs';
  const { CREDENTIALS_DIRECTORY: folder, READ_STDIN: stdin } = process.env;
  console.log(JSON.stringify({
    argv0: process.argv0,
    args: process.argv.slice(2),
    env: Object.entries(process.env)
      .filter(([name]) => /^E\\d+$/.test(name))
      .sort(([a], [b]) => a.slice(1) - b.slice(1))
      .map(([, value]) => value),
    stdin: stdin && readFileSync(0, 'utf8'),
    credentials: folder && Object.fromEntries(
      readdirSync(folder).map((name) => [name, readFileSync(folder + '/' + name, 'utf8')]),
    ),
  }));
`;

const CREDENTIAL = `per%cent"'*[]=;#$~,`;

/** Each a file of variables, and another one that its path matches as a wildcard. */
const WILDCARDS = [
  ['/srv/x[1].env', '/srv/x1.env'],
  [String.raw`/srv/a\b.env`, '/srv/ab.env'],
  ['/srv/s*r.env', '/srv/szr.env'],
  ['/srv/q?r.env', '/srv/qzr.env'],
  ['/srv/end\\', '/srv/end'],
] as const;

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a program of systemd ${distribution.release} gets each word, variable, line of input and credential as it is written`, async (t) => {
    // Arrange
    const NODE = '/usr/local/bin/node';
    const run = (...args: string[]) => [[NODE, '/dump.mjs', ...args]];
    const credentials = Object.fromEntries(
      HARD.filter((text) => text !== '' && text.length < 1_000).map(
        (text, index) => [`c${index}`, text],
      ),
    );
    const services: Record<string, object> = {
      args: { ExecStart: run(...HARD) },
      env: {
        ExecStart: run(),
        Environment: Object.fromEntries(
          HARD.map((text, index) => [`E${index}`, text]),
        ),
      },
      stdin: {
        ExecStart: run(),
        Environment: { READ_STDIN: 'yes' },
        StandardInput: {
          data: [
            { StandardInputText: 'first' },
            { StandardInputData: Buffer.from('raw\0') },
            ...HARD.filter((text) => text !== '').map((StandardInputText) => ({
              StandardInputText,
            })),
          ],
        },
      },
      credentials: {
        ExecStart: run(),
        SetCredential: { ...credentials, [CREDENTIAL]: 'x' },
        ImportCredential: ['seen.*:new%"\'*.'],
        LoadCredential: [{ id: 'file', path: '/srv/a"b\'c%d$e;#:f' }],
      },
      specifiers: {
        ExecStart: [
          [
            NODE,
            '/dump.mjs',
            specified`%n ${'%n $V'} %%`,
            { variable: 'V' },
            { variables: 'V' },
            { variable: 'NOPE' },
            { variables: 'NOPE' },
          ],
        ],
        Environment: { V: 'a  b' },
      },
      files: {
        ExecStart: run(),
        EnvironmentFile: WILDCARDS.map(([path]) => path),
      },
      search: { ExecStart: [[{ search: '$found' }, '/dump.mjs', 'a', 'b']] },
      argv0: {
        ExecStart: [{ command: [NODE, '/dump.mjs'], argv0: 'my $V %n "name' }],
      },
      shell: {
        ExecStart: [
          {
            shell: 'plain',
            script: `${NODE} /dump.mjs "a b" '$V' "$V" 100%`,
          },
        ],
        Environment: { V: 'a  b' },
      },
      // The path keeps its `$`, and so does the name that the program sees.
      dollars: {
        ExecStart: [['/srv/${V}$$/no%de', '/dump.mjs']],
        Environment: { V: 'x' },
      },
    };
    const names = Object.keys(services);
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles([
      { path: '/dump.mjs', data: DUMP, mode: 0o644 },
      { path: '/srv/a"b\'c%d$e;#:f', data: 'loaded', mode: 0o644 },
      { path: '/etc/credstore/seen.one', data: 'imported', mode: 0o600 },
      ...WILDCARDS.flatMap(([path, match], index) => [
        { path, data: `E${index}=own\n`, mode: 0o644 },
        { path: match, data: `E${index}=other\n`, mode: 0o644 },
      ]),
      ...names.map((name) => ({
        path: `/etc/systemd/system/p-${name}.service`,
        data: render({
          Service: {
            Type: 'oneshot',
            StandardOutput: { append: `/srv/out 100% "${name}` },
            ...services[name],
          },
        }),
        mode: 0o644,
      })),
    ]);

    // Act
    const started = await machine.exec({
      Cmd: [
        'sh',
        '-ec',
        `
          mkdir -p '/srv/\${V}$$'
          ln -s ${NODE} '/srv/\${V}$$/no%de'
          ln -s ${NODE} '/usr/local/bin/$found'
          systemctl daemon-reload
          for name in ${names.join(' ')}; do
            systemctl start "p-$name.service"
            cat '/srv/out 100% "'"$name"
          done
        `,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(started.exitCode, 0, started.output);
    const lines = started.stdout
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line));
    const none = { argv0: NODE, args: [], env: [] };
    const got = Object.fromEntries(
      names.map((name, index) => [name, lines[index]]),
    );
    assert.deepEqual(got, {
      args: { ...none, args: HARD },
      env: { ...none, env: HARD },
      stdin: { ...none, stdin: `first\nraw\0${HARD.slice(1).join('\n')}\n` },
      credentials: {
        ...none,
        credentials: {
          ...credentials,
          [CREDENTIAL]: 'x',
          'new%"\'*.one': 'imported',
          file: 'loaded',
        },
      },
      specifiers: {
        ...none,
        args: ['p-specifiers.service %n $V %', 'a  b', 'a', 'b', ''],
      },
      files: { ...none, env: WILDCARDS.map(() => 'own') },
      search: { ...none, argv0: '$found', args: ['a', 'b'] },
      argv0: { ...none, argv0: 'my $V %n "name' },
      shell: { ...none, args: ['a b', '$V', 'a  b', '100%'] },
      dollars: { ...none, argv0: '/srv/${V}$$/no%de' },
    });
  }),
);

/** Paths with what the parsers of systemd split, unquote, unescape or expand. */
const HARD_PATHS = [
  '/a b',
  "/ap'os",
  '/q"uo',
  '/q"uo\'te',
  String.raw`/back\slash`,
  String.raw`/x\x2dy`,
  '/end\\',
  '/per%cent',
  '/dol$lar',
  '/semi;colon',
  '/#hash',
  '/col:on',
  '/comma,x',
  '/tab\tin',
  '/عé😀',
  String.raw`/a:b c\"'%d`,
  String.raw`/a:b c\'%d`,
] as const;
const without = (lost: RegExp) => HARD_PATHS.filter((path) => !lost.test(path));
/** The paths that a service starts with: systemd reads the others back too, and then loses them. */
const BIND = without(/"/);
const TEMPORARY = without(/[:\\]/);
const IMAGES = without(/["']/);
const EXTENSIONS = without(/["':]/);
/** The mount options of an image, and of the root image, which can have a quote. */
const IMAGE_OPTIONS = { root: 'ro,x=50%', usr: 'nosuid' };
const ROOT_OPTIONS = { root: 'ro,x=50%,y="a\'b;#$é"', usr: 'nosuid' };

/** A key with a value, the property that has it on the bus, and what the property has. */
const READ_BACK: {
  key: string;
  value: unknown;
  property: string;
  expected: unknown;
}[] = [
  {
    key: 'ReadWritePaths',
    value: HARD_PATHS,
    property: 'ReadWritePaths',
    expected: HARD_PATHS,
  },
  {
    key: 'ReadOnlyPaths',
    value: [{ path: '/a b', ignoreMissing: true, inRoot: true }, '/c'],
    property: 'ReadOnlyPaths',
    expected: ['-+/a b', '/c'],
  },
  {
    key: 'BindPaths',
    value: [
      ...BIND,
      ...BIND.map((path) => ({
        source: path,
        destination: `${path}/x 'y`,
        ignoreMissing: true,
        recursive: false,
      })),
    ],
    property: 'BindPaths',
    // 16384 is MS_REC of mount(2).
    expected: [
      ...BIND.map((path) => [path, path, false, 16_384]),
      ...BIND.map((path) => [path, `${path}/x 'y`, true, 0]),
    ],
  },
  {
    key: 'TemporaryFileSystem',
    value: [
      ...TEMPORARY,
      ...TEMPORARY.map((path) => ({ path, options: 'mode=0700,size=50%' })),
    ],
    property: 'TemporaryFileSystem',
    expected: [
      ...TEMPORARY.map((path) => [path, '']),
      ...TEMPORARY.map((path) => [path, 'mode=0700,size=50%']),
    ],
  },
  {
    key: 'MountImages',
    value: IMAGES.map((path) => ({
      source: `/i${path}`,
      destination: `/m${path}`,
      options: IMAGE_OPTIONS,
    })),
    property: 'MountImages',
    expected: IMAGES.map((path) => [
      `/i${path}`,
      `/m${path}`,
      false,
      [
        ['root', 'ro,x=50%'],
        ['usr', 'nosuid'],
      ],
    ]),
  },
  {
    key: 'ExtensionImages',
    value: [
      { source: '/a b\nc', options: { root: 'ro' }, ignoreMissing: true },
      ...EXTENSIONS,
    ],
    property: 'ExtensionImages',
    expected: [
      ['/a b\nc', true, [['root', 'ro']]],
      ...EXTENSIONS.map((path) => [path, false, []]),
    ],
  },
  {
    key: 'RootImageOptions',
    value: ROOT_OPTIONS,
    property: 'RootImageOptions',
    expected: Object.entries(ROOT_OPTIONS),
  },
  {
    key: 'StateDirectory',
    value: [
      { path: "a:b '\\%", symlink: 'c d\n', readOnly: true },
      { path: 'e', readOnly: true },
      ' f',
    ],
    property: 'StateDirectorySymlink',
    expected: [
      [' f', '', 0],
      ["a:b '\\%", 'c d\n', 1],
      ['e', '', 1],
    ],
  },
  {
    key: 'ExecSearchPath',
    value: HARD_PATHS,
    property: 'ExecSearchPath',
    expected: HARD_PATHS,
  },
  {
    key: 'OpenFile',
    value: [
      {
        path: '/a:b\nc%d ',
        name: 'n',
        mode: 'append',
        graceful: true,
      },
      { path: '/g', graceful: true },
    ],
    property: 'OpenFile',
    // The bits of `append` and `graceful`.
    expected: [
      ['/a:b\nc%d ', 'n', 10],
      ['/g', 'g', 8],
    ],
  },
  {
    key: 'UnsetEnvironment',
    value: ['A', 'B=c d"e\\%\n$x'],
    property: 'UnsetEnvironment',
    expected: ['A', 'B=c d"e\\%\n$x'],
  },
  {
    key: 'SupplementaryGroups',
    value: ['root', 'a b', String.raw`c\d`],
    property: 'SupplementaryGroups',
    expected: ['root', 'a b', String.raw`c\d`],
  },
  {
    key: 'SyslogIdentifier',
    value: 'a "b\' $x %h \\y',
    property: 'SyslogIdentifier',
    expected: 'a "b\' $x %h \\y',
  },
  {
    key: 'CapabilityBoundingSet',
    value: 'none',
    property: 'CapabilityBoundingSet',
    expected: 0,
  },
  // systemd reads a bare number as microseconds here, and as nanoseconds in the next.
  {
    key: 'LimitRTTIME',
    value: new TimeSpanExpression('1min 5', 65_000_000n),
    property: 'LimitRTTIME',
    expected: 65_000_000,
  },
  {
    key: 'TimerSlackNSec',
    value: 5,
    property: 'TimerSlackNSec',
    expected: 5_000_000_000,
  },
  {
    key: 'LimitCPU',
    value: { soft: 5, hard: '1min' },
    property: 'LimitCPU',
    expected: 60,
  },
];

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} reads each value back as it is written`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles(
      READ_BACK.map(({ key, value }) => ({
        path: `/etc/systemd/system/r-${key}.service`,
        data: render({
          Service: { ExecStart: [['/bin/true']], [key]: value },
        }),
        mode: 0o644,
      })),
    );

    // Act
    const read = await machine.exec({
      Cmd: [
        'bash',
        '-ec',
        `
          systemctl daemon-reload
          bus='busctl --json=short call org.freedesktop.systemd1'
          ${READ_BACK.map(
            ({ key, property }) => `
          path=$($bus /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager LoadUnit s r-${key}.service | cut -d'"' -f8)
          $bus "$path" org.freedesktop.DBus.Properties Get ss org.freedesktop.systemd1.Service ${property}`,
          ).join('')}
        `,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(read.exitCode, 0, read.output);
    const Property = z.object({
      data: z.tuple([z.object({ data: z.unknown() })]),
    });
    assert.deepEqual(
      read.stdout
        .trim()
        .split('\n')
        .map((line) => Property.parse(JSON.parse(line)).data[0].data),
      READ_BACK.map(({ expected }) => expected),
    );
  }),
);

const JournalEntry = z.object({
  A: z.union([z.string(), z.array(z.number())]),
  B: z.string(),
});

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a service of systemd ${distribution.release} starts with each path and field of the journal as it is written`, async (t) => {
    // Arrange
    const fields = { A: ' a"\'\\%\uFFFEb', B: 'tab\tin %n ' };
    const folders = BIND.map((path) => path.slice(1));
    const mounts: Record<string, object> = {
      BindPaths: BIND.map((path) => ({
        source: path,
        destination: `${path}/m`,
        ignoreMissing: true,
      })),
      TemporaryFileSystem: TEMPORARY,
      MountImages: IMAGES.map((path) => ({
        source: path,
        destination: path,
        ignoreMissing: true,
        options: IMAGE_OPTIONS,
      })),
      ExtensionImages: EXTENSIONS.map((path) => ({
        source: path,
        ignoreMissing: true,
        options: IMAGE_OPTIONS,
      })),
    };
    const services: Record<string, object> = {
      ...Object.fromEntries(
        Object.entries(mounts).map(([key, value]) => [key, { [key]: value }]),
      ),
      folders: {
        StateDirectory: folders.map((name, index) => ({
          path: `paths/${name}`,
          symlink: `links/${index}${name}`,
        })),
      },
      options: { RootImageOptions: ROOT_OPTIONS },
      fields: {
        // systemd 263 deletes the file of the fields when the service ends, and journald can read it after that. So the service ends after journald has the line.
        ExecStart: [
          ['/bin/echo', 'mark'],
          ['/usr/bin/journalctl', '--sync'],
        ],
        LogExtraFields: fields,
      },
    };
    const names = Object.keys(services);
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles(
      names.map((name) => ({
        path: `/etc/systemd/system/s-${name}.service`,
        data: render({
          Service: {
            Type: 'oneshot',
            ExecStart: [['/bin/true']],
            ...services[name],
          },
        }),
        mode: 0o644,
      })),
    );

    // Act
    const started = await machine.exec({
      Cmd: [
        'bash',
        '-ec',
        `
          systemctl daemon-reload
          for name in ${names.join(' ')}; do
            systemctl start "s-$name.service" || true
            systemctl show --value --property ExecMainStatus "s-$name.service"
          done 2>/dev/null
          for folder in paths links; do
            node -p 'JSON.stringify(fs.readdirSync("/var/lib/'$folder'"))'
          done
          journalctl --output json --unit s-fields.service MESSAGE=mark
        `,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(started.exitCode, 0, started.output);
    const lines = started.stdout.trim().split('\n');
    // The container has no mount namespaces, so a service with a mount ends with 226 once systemd has read its paths. It ends with 1 when systemd cannot read them.
    assert.deepEqual(
      Object.fromEntries(names.map((name, index) => [name, lines[index]])),
      Object.fromEntries(
        names.map((name) => [name, name in mounts ? '226' : '0']),
      ),
    );
    const [paths, links, entry] = lines
      .slice(names.length)
      .map((line): unknown => JSON.parse(line));
    assert.deepEqual(
      new Set(z.array(z.string()).parse(paths)),
      new Set(folders),
    );
    assert.deepEqual(
      new Set(z.array(z.string()).parse(links)),
      new Set(folders.map((name, index) => `${index}${name}`)),
    );
    const { A, B } = JournalEntry.parse(entry);
    assert.deepEqual(
      // The journal prints the bytes of a text with a noncharacter.
      { A: typeof A === 'string' ? A : Buffer.from(A).toString(), B },
      fields,
    );
  }),
);

/** For each kind that takes one, a value with `%I`. The name of a user or a unit with a newline is no name, and systemd then does not load the unit. */
const UNESCAPING: {
  readonly [K in Kind]?: KindValues[K] | readonly KindValues[K][];
} = {
  bind_paths: [
    { source: specified`/run/%I`, destination: '/m', ignoreMissing: true },
  ],
  bus_name: specified`%I`,
  colon_separated_paths: [specified`/run/%I`],
  directories_configuration: [{ path: specified`q/%I` }],
  directories_linked: [{ path: specified`q/%I`, symlink: specified`l/%I` }],
  environ: { A: specified`%I` },
  exec_input: { file: specified`/run/%I` },
  exec_output: { append: specified`/run/%I` },
  extension_images: [{ source: specified`/run/%I`, ignoreMissing: true }],
  ip_filter_bpf_progs: [specified`/run/%I`],
  load_credential: [{ id: 'a', path: specified`/run/%I` }],
  log_extra_fields: { A: specified`%I` },
  mount_images: [
    { source: specified`/run/%I`, destination: '/m', ignoreMissing: true },
  ],
  namespace_path_strv: [{ path: specified`/run/%I`, ignoreMissing: true }],
  pid_file: specified`/run/%I`,
  service_sockets: [specified`%I.socket`],
  temporary_filesystems: [specified`/run/%I`],
  unit_env_file: [{ path: specified`/run/%I`, ignoreMissing: true }],
  unit_path_printf: specified`/run/%I`,
  unit_slice: specified`%I.slice`,
  unit_string_printf: specified`%I`,
  working_directory: { path: specified`/run/%I`, ignoreMissing: true },
};

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`the name of an instance changes no other setting of a service of systemd ${distribution.release}, whatever key has it`, async (t) => {
    // Arrange
    const service = { Type: 'oneshot', ExecStart: [['/bin/true']] };
    const units = {
      // Written by hand, to see that the probe finds what the renderer refuses.
      control: `${render({ Service: service })}SyslogIdentifier=%I\n`,
      ...Object.fromEntries(
        Object.entries(SECTIONS.Service).flatMap(([key, kind]) => {
          const value = UNESCAPING[kind];
          return value === undefined || UNESCAPED.has(key)
            ? []
            : [[key, render({ Service: { ...service, [key]: value } })]];
        }),
      ),
    };
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles(
      Object.entries(units).map(([key, data]) => ({
        path: `/etc/systemd/system/i-${key}@.service`,
        data,
        mode: 0o644,
      })),
    );
    const names = Object.keys(units).map((key) =>
      instanceName(`i-${key}@.service`, 'x\nexec-context-umask=no-mode'),
    );

    // Act
    const started = await machine.exec({
      Cmd: [
        'bash',
        '-ec',
        `
          systemctl daemon-reload
          for name in "$@"; do
            systemctl start "$name" 2>/dev/null || true
            systemctl show --property LoadState,ExecMainStatus "$name" | sort | paste -sd ' '
          done
        `,
        'bash',
        ...names,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(started.exitCode, 0, started.output);
    const answers = started.stdout.trim().split('\n');
    // The process that starts the service ends with 1 at a mode that it cannot read, and with 0, or 226 for a mount, at the name as a text.
    assert.deepEqual(
      Object.keys(units).filter(
        (_, index) =>
          !/^ExecMainStatus=(?:0|226) LoadState=loaded$/.test(
            answers[index] ?? '',
          ),
      ),
      ['control'],
    );
    assert.equal(answers[0], 'ExecMainStatus=1 LoadState=loaded');
  }),
);
