import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { type WithoutSpecifiers, assignments } from './assignment.ts';
import {
  CalendarExpression,
  type Text,
  TimeSpanExpression,
  specified,
} from './values.ts';

/** Each sign that one of the two parsers reads in a way of its own. */
const HARD = `/a 100% %h %% "b' \\c:d$e;#`;

interface Written {
  section: 'Unit' | 'Service';
  key: string;
  value: unknown;
  /** With no key and no `=`. */
  texts: string[];
}
const WRITTEN: Written[] = [
  {
    section: 'Unit',
    key: 'Description',
    value: '100% %h %%',
    texts: ['100% %h %%'],
  },
  {
    section: 'Unit',
    key: 'Documentation',
    value: ['file:/a\\b%', 'man:x(1)'],
    texts: [String.raw`"file:/a\\b%" man:x(1)`],
  },
  {
    section: 'Unit',
    key: 'After',
    value: ['a\\x2db.service', 'c.socket'],
    texts: [String.raw`"a\\x2db.service" c.socket`],
  },
  {
    section: 'Unit',
    key: 'RequiresMountsFor',
    value: ['/a:b$e;#%', '/z'],
    texts: ['/a:b$e;#% /z'],
  },
  {
    section: 'Unit',
    key: 'ConditionPathExists',
    value: [{ value: HARD, not: true, any: true }, '/z'],
    texts: [`|!${HARD}`, '/z'],
  },
  {
    section: 'Service',
    key: 'WorkingDirectory',
    value: { path: HARD, ignoreMissing: true },
    texts: [`-${HARD}`],
  },
  {
    section: 'Service',
    key: 'Environment',
    value: { A: HARD, B: 'a\nb' },
    texts: [String.raw`"A=/a 100% %h %% \"b' \\c:d$e;#" "B=a\nb"`],
  },
  {
    section: 'Service',
    key: 'LogExtraFields',
    value: { A: 'b%c', B: '"\\d' },
    texts: ['A=b%c', String.raw`B="\d`],
  },
  {
    section: 'Service',
    key: 'StandardInput',
    value: { file: HARD },
    texts: [`file:${HARD}`],
  },
  {
    section: 'Service',
    key: 'StandardOutput',
    value: { append: HARD },
    texts: [`append:${HARD}`],
  },
  {
    section: 'Service',
    key: 'ExecStartPre',
    value: [
      { command: ['/bin/a%', HARD.replace('$', '')], ignoreFailure: true },
      { shell: 'login', script: 'echo a' },
      ['/bin/b'],
    ],
    texts: [
      String.raw`-"/bin/a%" "/a 100% %h %% \"b' \\c:de;#"`,
      '|@ "echo a"',
      '"/bin/b"',
    ],
  },
  {
    section: 'Service',
    key: 'EnvironmentFile',
    value: ['/a%*'],
    texts: [String.raw`/a%\*`],
  },
  {
    section: 'Service',
    key: 'StateDirectory',
    value: [
      "a'b %e",
      { path: 'f:', symlink: 'g:\\h' },
      { path: 'j', symlink: 'k', readOnly: true },
    ],
    texts: [String.raw`"a\\'b %e" "f\\::g\\:\\\\h" j:k:ro`],
  },
  {
    section: 'Service',
    key: 'ConfigurationDirectory',
    value: ['a b%', 'c'],
    texts: ['"a b%" c'],
  },
  {
    section: 'Service',
    key: 'IODeviceWeight',
    value: [{ device: '/dev/a:b%', value: 100 }],
    texts: ['/dev/a:b% 100'],
  },
  {
    section: 'Service',
    key: 'IODeviceLatencyTargetSec',
    value: [{ device: '/dev/a$b%', value: '5s' }],
    texts: ['/dev/a$b% 5s'],
  },
  {
    section: 'Service',
    key: 'IOReadBandwidthMax',
    value: [
      { device: '/dev/a#b%', value: '1M' },
      { device: '/dev/c', value: 5 },
    ],
    texts: ['/dev/a#b% 1M', '/dev/c 5'],
  },
  {
    section: 'Service',
    key: 'DeviceAllow',
    value: [{ device: '/dev/a:b%', access: 'rw' }],
    texts: ['/dev/a:b% rw'],
  },
  // systemd-run refuses the space with a message.
  {
    section: 'Service',
    key: 'DeviceAllow',
    value: [{ device: '/dev/a b', access: 'rw' }],
    texts: ['/dev/a b rw'],
  },
  {
    section: 'Service',
    key: 'IPAddressAllow',
    value: ['localhost', '10.0.0.0/8', 'any'],
    texts: ['localhost', '10.0.0.0/8', 'any'],
  },
  {
    section: 'Service',
    key: 'ExecSearchPath',
    value: ['/a b"%c', '/d'],
    texts: [String.raw`"/a b\"%c" /d`],
  },
  {
    section: 'Service',
    key: 'SupplementaryGroups',
    value: ["a'%c", 'd'],
    texts: [`"a'%c" d`],
  },
  {
    section: 'Service',
    key: 'ReadWritePaths',
    value: [
      { path: "/a 100% %h %% b':d$e;#", ignoreMissing: true, inRoot: true },
      '/z',
    ],
    texts: [`"-+/a 100% %h %% b':d$e;#" /z`],
  },
  {
    section: 'Service',
    key: 'BindPaths',
    value: [{ source: '/a%h$b', destination: '/c%', recursive: false }],
    texts: ['/a%h$b:/c%:norbind'],
  },
  {
    section: 'Service',
    key: 'TemporaryFileSystem',
    value: [{ path: '/a%h', options: 'mode=0700' }, '/b'],
    texts: ['/a%h:mode=0700 /b'],
  },
  {
    section: 'Service',
    key: 'SetCredential',
    value: { 'a%%': 'b%%\\ \n' },
    texts: [String.raw`a%%:b%%\\ \n`],
  },
  {
    section: 'Service',
    key: 'LoadCredential',
    value: [{ id: 'a%h', path: '/b%%' }],
    texts: ['a%h:/b%%'],
  },
  {
    section: 'Service',
    key: 'ImportCredential',
    value: ['a%%*', 'b%h.*:c'],
    texts: ['a%%*', 'b%h.*:c'],
  },
  {
    section: 'Service',
    key: 'OpenFile',
    value: [
      { path: '/a:b "\\c ', name: 'd' },
      { path: '/a', name: 'd ', mode: 'append' },
    ],
    texts: [String.raw`/a\x3ab "\\c\x20:d`, String.raw`/a:d\x20:append`],
  },
  {
    section: 'Service',
    key: 'RestrictNamespaces',
    value: { deny: ['user', 'net'] },
    texts: ['~user net'],
  },
  {
    section: 'Service',
    key: 'RestrictFileSystems',
    value: ['a%%b', 'ext4'],
    texts: ['a%%b ext4'],
  },
  {
    section: 'Service',
    key: 'RestrictNetworkInterfaces',
    value: { deny: ['eth0', 'lo'] },
    texts: ['~eth0 lo'],
  },
  {
    section: 'Service',
    key: 'RestrictNamespaces',
    value: false,
    texts: ['false'],
  },
  {
    section: 'Service',
    key: 'DelegateNamespaces',
    value: true,
    texts: ['true'],
  },
  {
    section: 'Service',
    key: 'LogFilterPatterns',
    value: { deny: ['a%%h'] },
    texts: ['~a%%h'],
  },
  {
    section: 'Service',
    key: 'DelegateSubgroup',
    value: 'a%%h',
    texts: ['a%%h'],
  },
  { section: 'Service', key: 'CPUQuota', value: '20%', texts: ['20%'] },
  { section: 'Service', key: 'CPUQuota', value: '20.5%', texts: ['20.5%'] },
  {
    section: 'Service',
    key: 'StateDirectoryQuota',
    value: '50.0%',
    texts: ['50.0%'],
  },
  {
    section: 'Service',
    key: 'PIDFile',
    value: '/run/a% b.pid',
    texts: ['/run/a% b.pid'],
  },
  // Each is a character that systemd takes in the path of a program.
  {
    section: 'Service',
    key: 'ExecStartPre',
    value: [['/opt/../a b%h;#~|(]{é\u0085'], [{ search: 'a%h' }]],
    texts: ['"/opt/../a b%h;#~|(]{é\u0085"', '"a%h"'],
  },
  // systemd drops the end of each.
  {
    section: 'Service',
    key: 'ExecStartPre',
    value: ['/', '/.', '//', '/./.'].map((end) => [`/bin/true${end}`]),
    texts: [
      '"/bin/true/"',
      '"/bin/true/."',
      '"/bin/true//"',
      '"/bin/true/./."',
    ],
  },
  { section: 'Service', key: 'Delegate', value: [], texts: [''] },
  {
    section: 'Service',
    key: 'CapabilityBoundingSet',
    value: 'none',
    texts: [''],
  },
  {
    section: 'Service',
    key: 'RefreshOnReload',
    value: true,
    texts: ['extensions credentials'],
  },
  {
    section: 'Service',
    key: 'RefreshOnReload',
    value: false,
    texts: [''],
  },
  {
    section: 'Service',
    key: 'RefreshOnReload',
    value: { deny: ['credentials'] },
    texts: ['~credentials'],
  },
];

void test.each(WRITTEN, ({ section, key, value, texts }) =>
  test(`${key} from ${JSON.stringify(value)} is written as systemd reads an assignment`, () => {
    const written = assignments(section, { [key]: value });

    assert.deepEqual(
      written,
      texts.map((text) => `${key}=${text}`),
    );
  }),
);

void test('the keys and the lines of a list have the order of a unit file', () => {
  const written = assignments('Socket', {
    SocketMode: 0o600,
    Listen: [
      { ListenStream: '/b%' },
      { ListenFIFO: '/c' },
      { ListenStream: '/a' },
    ],
    Accept: false,
  });

  assert.deepEqual(written, [
    'Accept=false',
    'ListenStream=/b%',
    'ListenFIFO=/c',
    'ListenStream=/a',
    'SocketMode=0600',
  ]);
});

/** One value for each sign, or each form, that systemd 263 or 259 writes into its own file in a way that it does not read back. */
const LOST: {
  section: 'Unit' | 'Service' | 'Socket';
  key: string;
  values: unknown[];
}[] = [
  {
    section: 'Unit',
    key: 'Documentation',
    values: [
      ['file:/secret a'],
      ['file:/secret\ta'],
      ['file:/secret"'],
      ["file:/secret'"],
      ['file:/secret\\'],
      ['man:%secret'],
    ],
  },
  {
    section: 'Unit',
    key: 'RequiresMountsFor',
    values: [
      ['/secret a'],
      ['/secret\ta'],
      ['/secret"'],
      ["/secret'"],
      ['/secret\\'],
      ['/%secret'],
      ['/%0secret'],
      ['/%%secret'],
    ],
  },
  {
    section: 'Service',
    key: 'BindPaths',
    values: [
      ['/secret a'],
      ['/secret\ta'],
      ["/secret'"],
      ['/secret:'],
      ['/secret\\'],
      [{ source: '/a', destination: '/secret a' }],
    ],
  },
  {
    section: 'Service',
    key: 'BPFProgram',
    values: [[{ type: 'egress', path: '/%secret' }]],
  },
  {
    section: 'Service',
    key: 'NFTSet',
    values: [
      [{ source: 'cgroup', family: 'inet', table: 'secret\\', set: 's' }],
    ],
  },
  {
    section: 'Service',
    key: 'ExecSearchPath',
    values: [['/secret\\a'], ['/secret:']],
  },
  {
    section: 'Service',
    key: 'SetCredential',
    values: [{ a: 'secret ' }, { secret: '' }],
  },
  {
    section: 'Service',
    key: 'DeviceAllow',
    values: [
      '/dev/secret"',
      "/dev/secret'",
      '/dev/secret\\',
      '/dev/%secret',
      '/dev/%%secret',
    ].map((device) => [{ device, access: 'r' }]),
  },
  {
    section: 'Service',
    key: 'IODeviceWeight',
    values: [
      '/dev/secret"',
      "/dev/secret'",
      '/dev/secret\\',
      '/dev/secret\t',
      '/dev/%secret',
    ].map((device) => [{ device, value: 100 }]),
  },
  {
    section: 'Service',
    key: 'IOReadBandwidthMax',
    values: [[{ device: '/dev/%secret', value: '1M' }]],
  },
  {
    section: 'Service',
    key: 'IODeviceLatencyTargetSec',
    values: [[{ device: '/dev/%secret', value: 1 }]],
  },
  {
    section: 'Service',
    key: 'ConfigurationDirectory',
    values: [['secret\na'], ['secret\ra']],
  },
  {
    section: 'Service',
    key: 'StateDirectory',
    values: [
      ['secret:'],
      ['secret\\'],
      ['secret\na'],
      ['secret\ra'],
      [{ path: 'secret', readOnly: true }],
      [{ path: 'secret a', symlink: 'b' }],
      [{ path: 'a', symlink: "secret'" }],
    ],
  },
  {
    section: 'Service',
    key: 'ExecStartPre',
    values: [
      ...['"', "'", '\\', '*', '?', '[', '\t', '\n'].map((end) => [
        [`/secret${end}`],
      ]),
      ...['/..', '/../', '/.././/'].map((end) => [[`/secret${end}`]]),
      ...['/', '/.', '//', '/./', '/..'].map((root) => [[root]]),
      [[{ search: 'secret*' }]],
      [[{ search: 'secret$' }]],
      [{ command: ['/secret"'], argv0: 'a' }],
      [['/bin/secret', '$']],
      [['/bin/secret', { variable: 'A' }]],
      [['/bin/secret', { variables: 'A' }]],
      [{ command: ['/bin/a', 'b'], argv0: '$secret' }],
      ...['$', '%', '-', '+', ':', '!', '@'].map((sign) => [
        { shell: 'plain', script: `${sign}secret` },
      ]),
    ],
  },
  { section: 'Service', key: 'PIDFile', values: ['/%hsecret', '/%%secret'] },
  ...['StateDirectoryQuota', 'CacheDirectoryQuota', 'LogsDirectoryQuota'].map(
    (key) => ({
      section: 'Service' as const,
      key,
      values: ['50.55%', '0.5%'],
    }),
  ),
  { section: 'Service', key: 'RootHash', values: ['/%secret'] },
  { section: 'Service', key: 'RootHashSignature', values: ['/%secret'] },
  { section: 'Service', key: 'SELinuxContext', values: ['-secret'] },
  { section: 'Service', key: 'ExtensionImages', values: [['/secret']] },
  {
    section: 'Service',
    key: 'MountImages',
    values: [[{ source: '/secret', destination: '/a' }]],
  },
  { section: 'Service', key: 'RootImageOptions', values: [{ root: 'secret' }] },
  { section: 'Service', key: 'ImportCredential', values: [['a.*:secret%']] },
  { section: 'Service', key: 'IPIngressFilterPath', values: [['/%secret']] },
  { section: 'Service', key: 'LogExtraFields', values: [{ A: 'secret a' }] },
  { section: 'Service', key: 'OOMRules', values: [['secret a']] },
  {
    section: 'Service',
    key: 'ReadWritePaths',
    values: [['/secret"'], ['/secret\\'], [{ path: '/secret"', inRoot: true }]],
  },
  { section: 'Service', key: 'DelegateNamespaces', values: [false] },
  {
    section: 'Service',
    key: 'RestrictNamespaces',
    values: [
      true,
      { deny: ['cgroup', 'ipc', 'mnt', 'net', 'pid', 'time', 'user', 'uts'] },
    ],
  },
  {
    section: 'Service',
    key: 'OpenFile',
    values: [
      [{ path: '/secret%' }],
      [{ path: '/a', name: 'secret%' }],
      [{ path: '/a', name: 'secret\\' }],
      [{ path: '/secret ' }],
      [{ path: '/a', name: 'secret ' }],
    ],
  },
  { section: 'Service', key: 'RestrictFileSystems', values: [['secret\\a']] },
  {
    section: 'Service',
    key: 'RestrictNetworkInterfaces',
    values: [['secret\\a'], { deny: ['secret\\a'] }],
  },
  {
    section: 'Service',
    key: 'TemporaryFileSystem',
    values: [
      ['/secret a'],
      ['/secret\ta'],
      ['/secret"'],
      ["/secret'"],
      ...['secret a', 'secret%', 'secret\\'].map((options) => [
        { path: '/a', options },
      ]),
    ],
  },
  {
    section: 'Service',
    key: 'SupplementaryGroups',
    values: [['secret a'], ['secret\\']],
  },
  {
    section: 'Socket',
    key: 'Symlinks',
    values: [
      ['/secret a'],
      ['/secret\ta'],
      ['/secret"'],
      ["/secret'"],
      ['/secret\\'],
    ],
  },
  { section: 'Socket', key: 'TCPCongestion', values: ['secret%'] },
];

void test.each(
  LOST.flatMap(({ values, ...row }) =>
    values.map((value) => ({ ...row, value })),
  ),
  ({ section, key, value }) =>
    test(`${key} from ${JSON.stringify(value)}, which a reload of the manager would change, is a RangeError with the key and without the value`, () => {
      const call = () => assignments(section, { [key]: value });

      assert.throws(call, (error) => {
        assert.ok(error instanceof RangeError);
        assert.ok(error.message.startsWith(`${key} of [${section}]: `));
        assert.match(error.message, /after a reload of the manager/);
        assert.doesNotMatch(error.message, /secret/);
        return true;
      });
    }),
);

const REFUSED: { what: string; key: string; value: unknown }[] = [
  {
    what: 'a value that a unit file cannot hold',
    key: 'WorkingDirectory',
    value: '/secret ',
  },
  {
    what: 'a space in the device of a limit',
    key: 'IOReadBandwidthMax',
    value: [{ device: '/dev/secret 1M', value: 100 }],
  },
  {
    what: 'a space in the device of a latency',
    key: 'IODeviceLatencyTargetSec',
    value: [{ device: '/dev/secret 1min', value: '5s' }],
  },
  // systemd reports a weight with any other text after the space.
  {
    what: 'a space at the end of the device of a weight',
    key: 'IODeviceWeight',
    value: [{ device: '/dev/secret ', value: 100 }],
  },
  ...['0.00099K', '0.0001 K', ' 0.0001K', 0, '0K', '0.0K'].map((value) => ({
    what: `a limit of ${value} for a device, which systemd reports only in a unit file,`,
    key: 'IOReadBandwidthMax',
    value: [{ device: '/dev/null', value }],
  })),
  ...['secret:', 'secret\\', "secret'"].map((path) => ({
    what: `the configuration folder ${path}`,
    key: 'ConfigurationDirectory',
    value: [path],
  })),
  {
    what: 'a configuration folder that is read-only',
    key: 'ConfigurationDirectory',
    value: [{ path: 'secret', readOnly: true }],
  },
  ...[
    ['secret:1'],
    ['eth0', 'secret/a'],
    ['secret%p'],
    ['secreté'],
    ['secret'.padEnd(128, 'x')],
    { deny: ['all'] },
    ['12'],
    ['..'],
  ].map((value) => ({
    what: `the interface ${JSON.stringify(value).slice(0, 20)}, which systemd reports only in a unit file,`,
    key: 'RestrictNetworkInterfaces',
    value,
  })),
];

void test.each(REFUSED, ({ what, key, value }) =>
  test(`${what} is a RangeError with the key and without the value`, () => {
    const call = () => assignments('Service', { [key]: value });

    assert.throws(call, (error) => {
      assert.ok(error instanceof RangeError);
      assert.ok(error.message.startsWith(`${key} of [Service]: `));
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }),
);

void test('a value for an assignment takes no specifier at any depth, and each other type of the package', () => {
  interface Keys {
    text: Text;
    nested: readonly (Text | { path: Text })[];
    bytes: Uint8Array;
    calendar: CalendarExpression;
    span: number | TimeSpanExpression;
  }
  const taken: WithoutSpecifiers<Keys> = {
    text: '%h',
    nested: ['a', { path: 'b' }],
    bytes: new Uint8Array(1),
    calendar: new CalendarExpression('Mon', 'Mon *-*-* 00:00:00'),
    span: new TimeSpanExpression('1h 5min', 3_900_000_000n),
  };

  const compiles = (): WithoutSpecifiers<Keys>[] => [
    // @ts-expect-error systemd expands no specifier in an assignment.
    { ...taken, text: specified`%h` },
    // @ts-expect-error The same in a list.
    { ...taken, nested: [specified`%h`] },
    // @ts-expect-error The same in an object of a list.
    { ...taken, nested: [{ path: specified`%h` }] },
  ];

  assert.equal(typeof compiles, 'function');
});
