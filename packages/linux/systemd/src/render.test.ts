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
import { TimeSpanExpression, specified } from './values.ts';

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
  /** The other keys of the section. */
  beside?: Record<string, unknown>;
}

/** "What systemd cannot write" of the design, and what else would say something else than it does. */
const REFUSED: Refused[] = [
  {
    what: 'a search for the program "+x"',
    key: 'ExecStart',
    value: [[{ search: '+x' }]],
  },
  {
    what: 'a field of the journal with a newline',
    key: 'LogExtraFields',
    value: { A: 'secret\nexec-context-umask=0777' },
  },
  {
    what: 'a value of TTYPath with /dev/%I',
    key: 'TTYPath',
    value: specified`/dev/%I`,
  },
  {
    what: 'a raw value that ends in "\\"',
    key: 'SyslogIdentifier',
    value: 'end\\',
  },
  {
    what: 'a raw value with a newline',
    key: 'SyslogIdentifier',
    value: 'a\nUser=root',
  },
  {
    what: 'an allowed name that begins with "~"',
    key: 'RestrictNetworkInterfaces',
    value: ['~eth0'],
  },
  {
    what: 'a first delay of 1min that no step makes longer',
    key: 'RestartSec',
    value: '1min',
    beside: { RestartMaxDelaySec: 60 },
  },
  {
    what: 'a size of 0.0001K, which systemd reads as 0,',
    key: 'MemorySwapMax',
    value: '0.0001K',
  },
  {
    what: 'a range of 010-011, which systemd reads as octal,',
    key: 'CPUAffinity',
    value: ['010-011'],
  },
  {
    what: 'a time of 0.5us, which systemd reads as 0,',
    key: 'RestartSec',
    value: new TimeSpanExpression('0.5us', 0n),
  },
  {
    what: 'a time of 0, which systemd reads as infinity,',
    key: 'TimeoutSec',
    value: 0,
  },
  {
    what: 'PrivateNetwork with a NetworkNamespacePath, which wins,',
    key: 'PrivateNetwork',
    value: true,
    beside: { NetworkNamespacePath: '/run/secret' },
  },
];

void test.each(REFUSED, ({ what, key, value, beside }) =>
  test(`${what} is a RangeError that names ${key} and not the value`, () => {
    assert.throws(
      () => render({ Service: { ...beside, [key]: value } }),
      (error) => {
        assert.ok(error instanceof RangeError, String(error));
        assert.ok(error.message.includes(key), error.message);
        assert.ok(!error.message.includes('secret'), error.message);
        return true;
      },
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
