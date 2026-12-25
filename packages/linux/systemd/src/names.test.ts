import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import {
  type AbsolutePath,
  type TemplateName,
  type UnitType,
  instanceName,
  isAbsolutePath,
  isUnitName,
  namedPathUnitName,
  pathUnitName,
} from './names.ts';
import {
  DISTRIBUTIONS,
  type Machine,
  ROOT,
  runProgram,
  startMachine,
} from './testing/machine.ts';

interface Instance {
  rule: string;
  template: TemplateName;
  instance: string;
}

interface Path {
  rule: string;
  path: AbsolutePath;
  type: UnitType;
}

// The functions answer these four tables below, and so does the systemd-escape of each machine.

const INSTANCES: (Instance & { name: string })[] = [
  {
    rule: 'a slash is a dash',
    template: 'w@.service',
    instance: 'a/b',
    name: 'w@a-b.service',
  },
  {
    rule: 'the root folder is a dash',
    template: 'w@.service',
    instance: '/',
    name: 'w@-.service',
  },
  {
    rule: 'each slash counts',
    template: 'w@.service',
    instance: '//a//b//',
    name: 'w@--a--b--.service',
  },
  {
    rule: 'a dash is escaped',
    template: 'w@.service',
    instance: 'a-b',
    name: 'w@a\\x2db.service',
  },
  {
    rule: 'a backslash is escaped',
    template: 'w@.service',
    instance: 'a\\x2d',
    name: 'w@a\\x5cx2d.service',
  },
  {
    rule: 'an at sign is escaped',
    template: 'w@.service',
    instance: 'a@b',
    name: 'w@a\\x40b.service',
  },
  {
    rule: 'letters, digits, colons, underscores and dots stay',
    template: 'w@.service',
    instance: 'Az09:_.',
    name: 'w@Az09:_..service',
  },
  {
    rule: 'a leading dot is escaped',
    template: 'w@.service',
    instance: '.a',
    name: 'w@\\x2ea.service',
  },
  {
    rule: 'only the first of two leading dots is escaped',
    template: 'w@.service',
    instance: '..',
    name: 'w@\\x2e..service',
  },
  {
    rule: 'a dot after a slash stays',
    template: 'w@.service',
    instance: '/.a',
    name: 'w@-.a.service',
  },
  {
    rule: 'a space and other punctuation are escaped',
    template: 'w@.service',
    instance: ' %+~',
    name: 'w@\\x20\\x25\\x2b\\x7e.service',
  },
  {
    rule: 'a control character has two digits',
    template: 'w@.service',
    instance: '\u0001\n\u007f',
    name: 'w@\\x01\\x0a\\x7f.service',
  },
  {
    rule: 'a character outside ASCII is escaped byte by byte',
    template: 'w@.service',
    instance: 'é🎉',
    name: 'w@\\xc3\\xa9\\xf0\\x9f\\x8e\\x89.service',
  },
  {
    rule: 'the prefix of the template stays as it is',
    template: '.a\\x2db:_-@.socket',
    instance: 'i',
    name: '.a\\x2db:_-@i.socket',
  },
  {
    rule: '255 characters are the most',
    template: 'w@.service',
    instance: 'x'.repeat(245),
    name: `w@${'x'.repeat(245)}.service`,
  },
];

const REFUSED_INSTANCES: Instance[] = [
  {
    rule: 'an instance with no text',
    template: 'w@.service',
    instance: '',
  },
  {
    rule: 'a name of 256 characters',
    template: 'w@.service',
    instance: 'x'.repeat(246),
  },
  {
    rule: 'a name that only its escapes make too long',
    template: 'w@.service',
    instance: 'é'.repeat(31),
  },
  {
    rule: 'a template with no prefix',
    template: '@.service',
    instance: 'i',
  },
  {
    rule: 'a template with a space',
    template: 'a b@.service',
    instance: 'i',
  },
  {
    rule: 'a template with a slash',
    template: 'a/b@.service',
    instance: 'i',
  },
  {
    rule: 'a template with a newline',
    template: 'a\n@.service',
    instance: 'i',
  },
  {
    rule: 'a template with a character outside ASCII',
    template: 'é@.service',
    instance: 'i',
  },
  {
    rule: 'a template that has an instance already',
    template: 'a@b@.service',
    instance: 'i',
  },
];

const COMPONENT_OF_255_BYTES = `${'é'.repeat(127)}x`;
const PATH_OF_4095_BYTES: AbsolutePath = `/${`${'x'.repeat(255)}/`.repeat(15)}${'y'.repeat(254)}`;

const PATHS: (Path & { name: string })[] = [
  {
    rule: 'the first slash is left out',
    path: '/home/me/data',
    type: 'mount',
    name: 'home-me-data.mount',
  },
  {
    rule: 'the root folder is a dash',
    path: '/',
    type: 'mount',
    name: '-.mount',
  },
  {
    rule: 'the root folder with more slashes is a dash',
    path: '///',
    type: 'slice',
    name: '-.slice',
  },
  {
    rule: 'repeated and trailing slashes are left out',
    path: '//a//b//',
    type: 'automount',
    name: 'a-b.automount',
  },
  {
    rule: 'a component of one dot is left out',
    path: '/./a/./b/.',
    type: 'mount',
    name: 'a-b.mount',
  },
  {
    rule: 'the parent of the root folder is the root folder',
    path: '/.././../a',
    type: 'mount',
    name: 'a.mount',
  },
  {
    rule: 'a dot is escaped at the start of the path only',
    path: '/.a/.b',
    type: 'mount',
    name: '\\x2ea-.b.mount',
  },
  {
    rule: 'three dots are a component like others',
    path: '/a/...',
    type: 'mount',
    name: 'a-....mount',
  },
  {
    rule: 'a dash is escaped',
    path: '/a-b/-',
    type: 'swap',
    name: 'a\\x2db-\\x2d.swap',
  },
  {
    rule: 'a backslash and an at sign are escaped',
    path: '/a\\b@c',
    type: 'path',
    name: 'a\\x5cb\\x40c.path',
  },
];

/** Mounts, because systemctl takes a path for the mount unit of it. systemd-escape prints these names whole, and no unit can have those. */
const LONG_PATHS: { rule: string; path: AbsolutePath; name: string }[] = [
  {
    rule: 'a name of 255 characters stays',
    path: `/${'d'.repeat(249)}`,
    name: `${'d'.repeat(249)}.mount`,
  },
  {
    rule: 'a name of 256 characters is cut to 255 and ends in a hash',
    path: `/${'d'.repeat(250)}`,
    name: `${'d'.repeat(232)}_caf585c93977e17e.mount`,
  },
  {
    rule: 'the cut can go through an escape',
    path: `/a${'é'.repeat(40)}`,
    name: `a${'\\xc3\\xa9'.repeat(28)}\\xc3\\xa_02ca79ccada73037.mount`,
  },
  {
    rule: '255 bytes are the most for a component',
    path: `/${COMPONENT_OF_255_BYTES}`,
    name: `${'\\xc3\\xa9'.repeat(29)}_8d864b4246a3b027.mount`,
  },
  {
    rule: '4095 bytes are the most, and what is left out does not count',
    path: `${PATH_OF_4095_BYTES}//./`,
    name: `${'x'.repeat(232)}_c73fe1966c44c832.mount`,
  },
];

const REFUSED_PATHS: Path[] = [
  { rule: 'a parent at the end', path: '/a/..', type: 'mount' },
  { rule: 'a parent in the middle', path: '/a/../b', type: 'mount' },
  {
    rule: 'a component of 256 bytes',
    path: `/${COMPONENT_OF_255_BYTES}x`,
    type: 'mount',
  },
  {
    rule: 'a path of 4096 bytes',
    path: `${PATH_OF_4095_BYTES}y`,
    type: 'mount',
  },
];

void test.each(INSTANCES, ({ rule, template, instance, name }) =>
  test(`in the name of an instance, ${rule}`, () => {
    assert.equal(instanceName(template, instance), name);
  }),
);

void test.each(REFUSED_INSTANCES, ({ rule, template, instance }) =>
  test(`instanceName refuses ${rule}`, () => {
    assert.throws(() => instanceName(template, instance), RangeError);
  }),
);

void test.each(PATHS, ({ rule, path, type, name }) =>
  test(`in the unit name of a path, ${rule}`, () => {
    assert.equal(pathUnitName(path, type), name);
  }),
);

void test.each(LONG_PATHS, ({ rule, path, name }) =>
  test(`in the unit name of a long path, ${rule}`, () => {
    assert.equal(pathUnitName(path, 'mount'), name);
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} gives the mount of each long path the same name`, async (t) => {
    await using machine = await startMachine(distribution, t.signal);

    const { output } = await machine.exec({
      Cmd: [
        'systemctl',
        'show',
        '--property=Id',
        '--value',
        '--',
        ...LONG_PATHS.map(({ path }) => path),
      ],
      ...ROOT,
    });

    assert.deepEqual(
      output.split('\n').filter((line) => line !== ''),
      LONG_PATHS.map(({ name }) => name),
    );
  }),
);

void test.each(REFUSED_PATHS, ({ rule, path, type }) =>
  test(`pathUnitName refuses ${rule}`, () => {
    assert.throws(() => pathUnitName(path, type), RangeError);
  }),
);

void test.each(
  [
    ...REFUSED_PATHS,
    { rule: 'a NUL', path: '/a\0', type: 'mount' },
  ] satisfies Path[],
  ({ rule, path, type }) =>
    test(`the message about ${rule} has the name of the path and not the path`, () => {
      assert.throws(
        () => namedPathUnitName(path, type, 'Where of [Mount]'),
        (error) =>
          error instanceof RangeError &&
          error.message.startsWith('Where of [Mount] ') &&
          !error.message.includes(path),
      );
    }),
);

void test.each(
  [
    { what: 'a NUL', text: 'a\0b' },
    { what: 'half of a surrogate pair', text: 'a\ud83c' },
  ],
  ({ what, text }) =>
    test(`both functions refuse ${what}, which no argument of systemd-escape can hold`, () => {
      assert.throws(() => instanceName('w@.service', text), RangeError);
      assert.throws(() => pathUnitName(`/${text}`, 'mount'), RangeError);
    }),
);

void test('a name that is not a template, a path that is not absolute and a type that systemd lacks do not compile', () => {
  const wrong = [
    // @ts-expect-error `worker.service` is one unit
    () => instanceName('worker.service', 'i'),
    // @ts-expect-error `w@i.service` is an instance already
    () => instanceName('w@i.service', 'i'),
    // @ts-expect-error `snapshot` is no unit type
    () => instanceName('w@.snapshot', 'i'),
    // @ts-expect-error `home/me` is not absolute
    () => pathUnitName('home/me', 'mount'),
    // @ts-expect-error `folder` is no unit type
    () => pathUnitName('/home/me', 'folder'),
  ];
  assert.equal(wrong.length, 5);
});

void test.each(
  [
    { what: 'an absolute path', path: '/home/me', absolute: true },
    {
      what: 'a path that starts with two slashes',
      path: '//x',
      absolute: true,
    },
    { what: 'a relative path', path: 'home/me', absolute: false },
    { what: 'an empty text', path: '', absolute: false },
    { what: 'a path of Windows', path: 'C:\\Users\\me', absolute: false },
  ],
  ({ what, path, absolute }) =>
    test(`isAbsolutePath ${absolute ? 'takes' : 'refuses'} ${what}`, () => {
      assert.equal(isAbsolutePath(path), absolute);
    }),
);

void test('pathUnitName takes a joined path only after isAbsolutePath', () => {
  const path = posix.join('/home/me', 'data');
  // @ts-expect-error a `string` can be relative
  const unchecked = () => pathUnitName(path, 'mount');

  assert.ok(isAbsolutePath(path));

  assert.equal(pathUnitName(path, 'mount'), 'home-me-data.mount');
  assert.equal(unchecked(), 'home-me-data.mount');
});

/** One run of systemd-escape, and what it must give: the names that it prints, or `null` for a refusal. */
interface Run {
  args: string[];
  names: string[] | null;
}

/** Does all runs in one call of the engine. */
async function assertSystemdEscape(machine: Machine, runs: Run[]) {
  const stdout = await runProgram(
    machine,
    ROOT,
    `
      import { spawnSync } from 'node:child_process';
      const runs = ${JSON.stringify(runs.map(({ args }) => args))};
      const answers = runs.map((args) => {
        const { error, status, stdout } = spawnSync('systemd-escape', args, { encoding: 'utf8' });
        if (error) throw error;
        return status === 0 ? stdout.trimEnd().split(' ') : null;
      });
      console.log(JSON.stringify(answers));
    `,
  );
  assert.deepEqual(
    JSON.parse(stdout),
    runs.map(({ names }) => names),
  );
}

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd-escape prints the name of each case and refuses each refused one, on systemd ${distribution.release}`, async (t) => {
    await using machine = await startMachine(distribution, t.signal);

    await assertSystemdEscape(machine, [
      ...INSTANCES.map(({ template, instance, name }) => ({
        args: [`--template=${template}`, '--', instance],
        names: [name],
      })),
      ...REFUSED_INSTANCES.map(({ template, instance }) => ({
        args: [`--template=${template}`, '--', instance],
        names: null,
      })),
      ...PATHS.map(({ path, type, name }) => ({
        args: ['--path', `--suffix=${type}`, '--', path],
        names: [name],
      })),
      ...REFUSED_PATHS.map(({ path, type }) => ({
        args: ['--path', `--suffix=${type}`, '--', path],
        names: null,
      })),
    ]);
  }),
);

const SEED = 'systemd-escape 1';
const TEXTS = 400;
const PARTS = [
  ...['', '', '', '', '/', '/', '/', '.', '.', '-', '-', '\\', '@', ':', '_'],
  ...['a', 'Z', '0', ' ', '%', '$', '"', "'", '~', '\n', '\t', '\u0001'],
  ...['\u007f', '\u0080', 'é', 'م', '€', '\ufeff', '🎉', '/../', '/./'],
];

/** Texts of up to 12 parts, the same ones for the same seed. */
function generatedTexts(): string[] {
  const bytes = createHash('shake256', { outputLength: TEXTS * 12 })
    .update(SEED)
    .digest();
  return Array.from({ length: TEXTS }, (_, index) =>
    Array.from(
      bytes.subarray(index * 12, index * 12 + 12),
      (byte) => PARTS[byte % PARTS.length],
    ).join(''),
  );
}

/** One run for the texts that `name` takes, and one for each text that it refuses, because systemd-escape stops at the first refusal. */
function planRuns<T extends string>(
  options: string[],
  texts: T[],
  name: (text: T) => string,
): Run[] {
  const taken: string[] = [];
  const names: string[] = [];
  const refused: Run[] = [];
  for (const text of texts) {
    try {
      names.push(name(text));
      taken.push(text);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      refused.push({ args: [...options, '--', text], names: null });
    }
  }
  return [{ args: [...options, '--', ...taken], names }, ...refused];
}

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`both functions give what systemd-escape gives for the ${TEXTS} texts of the seed ${JSON.stringify(SEED)}, on systemd ${distribution.release}`, async (t) => {
    await using machine = await startMachine(distribution, t.signal);
    const texts = generatedTexts();

    await assertSystemdEscape(machine, [
      ...planRuns(['--template=w@.service'], texts, (text) =>
        instanceName('w@.service', text),
      ),
      ...planRuns(
        ['--path', '--suffix=mount'],
        texts.map((text): AbsolutePath => `/${text}`),
        (path) => pathUnitName(path, 'mount'),
      ),
    ]);
  }),
);

void test.each(
  [
    'a.service',
    'a.socket',
    'dev-sda.device',
    '-.mount',
    'a.automount',
    'a.swap',
    'a.target',
    'a.path',
    'a.timer',
    '-.slice',
    'init.scope',
    'com.example.a@b.service',
  ],
  (name) =>
    test(`isUnitName() takes ${name}`, () => {
      assert.equal(isUnitName(name), true);
    }),
);

void test.each(
  [
    'service',
    'a.conf',
    'a.service.d',
    'a.myservice',
    'a.Service',
    'a.constructor',
    '',
    undefined,
    null,
    1,
    ['a.service'],
  ],
  (value) =>
    test(`isUnitName() refuses ${JSON.stringify(value)}`, () => {
      assert.equal(isUnitName(value), false);
    }),
);
