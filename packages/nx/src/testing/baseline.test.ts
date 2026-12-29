import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { compare, gt } from 'semver';

import { test } from '@zukhruf/parameterized-test';

import initGenerator from '../generators/init/generator.ts';
import {
  type AcceptedDifference,
  assertOnlyAccepted,
  differences,
  fresh,
  migrated,
  migrationsAbove,
  readMigrations,
} from './baseline.ts';

/** Compares two trees of the release 0.8.674, given as path to content. */
async function check(
  migratedFiles: Record<string, string>,
  freshFiles: Record<string, string>,
  accepted: AcceptedDifference[],
): Promise<void> {
  const found = await differences(
    new Map(Object.entries(migratedFiles)),
    new Map(Object.entries(freshFiles)),
  );
  assertOnlyAccepted('0.8.674', found, accepted);
}

test('a list of a JSON file in another order fails with each index, its migrated value and its fresh value', async () => {
  await assert.rejects(
    check(
      { 'nx.json': '{ "plugins": ["a", "@nx/vite/plugin", "@nx/js/node"] }' },
      { 'nx.json': '{ "plugins": ["a", "@nx/js/node", "@nx/vite/plugin"] }' },
      [],
    ),
    {
      message: `nx.json plugins[1]
  migrated from 0.8.674: "@nx/vite/plugin"
  fresh: "@nx/js/node"
nx.json plugins[2]
  migrated from 0.8.674: "@nx/js/node"
  fresh: "@nx/vite/plugin"`,
    },
  );
});

test('a key that the migrated tree lacks fails, also when all it holds is a command', async () => {
  await assert.rejects(
    check(
      { 'apps/a/package.json': '{ "nx": { "targets": { "a": 1 } } }' },
      {
        'apps/a/package.json':
          '{ "nx": { "targets": { "a": 1, "serve": { "command": "node ." } } }, "type": "module" }',
      },
      [],
    ),
    {
      message: `apps/a/package.json nx.targets.serve
  migrated from 0.8.674: (none)
  fresh: {}
apps/a/package.json type
  migrated from 0.8.674: (none)
  fresh: "module"`,
    },
  );
});

test('an empty list that the fresh tree lacks fails', async () => {
  await assert.rejects(
    check(
      { 'tsconfig.json': '{ "files": [] }' },
      { 'tsconfig.json': '{}' },
      [],
    ),
    {
      message: `tsconfig.json files
  migrated from 0.8.674: []
  fresh: (none)`,
    },
  );
});

test('a dependency that the migrated tree lacks fails, and its version is not printed', async () => {
  await assert.rejects(
    check(
      { 'package.json': '{ "devDependencies": { "a": "1.0.0" } }' },
      {
        'package.json': '{ "devDependencies": { "a": "2.0.0", "b": "1.0.0" } }',
      },
      [],
    ),
    {
      message: `package.json devDependencies.b
  migrated from 0.8.674: (none)
  fresh: a version`,
    },
  );
});

test('a word in the place of a version fails', async () => {
  await assert.rejects(
    check(
      { 'package.json': '{ "devDependencies": { "a": "undefined" } }' },
      { 'package.json': '{ "devDependencies": { "a": "1.0.0" } }' },
      [],
    ),
    {
      message: `package.json devDependencies.a
  migrated from 0.8.674: "undefined"
  fresh: a version`,
    },
  );
});

test('a dependency that lost its alias, or has another one, fails', async () => {
  await assert.rejects(
    check(
      {
        'package.json':
          '{ "devDependencies": { "@typescript/native": "7.1.2", "typescript": "npm:typescript@6.0.2" } }',
      },
      {
        'package.json':
          '{ "devDependencies": { "@typescript/native": "npm:typescript@7.1.2", "typescript": "npm:@typescript/typescript6@6.0.2" } }',
      },
      [],
    ),
    {
      message: `package.json devDependencies.@typescript/native
  migrated from 0.8.674: a version
  fresh: npm:typescript@a version
package.json devDependencies.typescript
  migrated from 0.8.674: npm:typescript@a version
  fresh: npm:@typescript/typescript6@a version`,
    },
  );
});

test('an override that refers to a dependency of the root is compared as it is', async () => {
  await assert.rejects(
    check(
      {
        'package.json':
          '{ "overrides": { "a": { "hono": "4.0.0" }, "b": { "hono": "$hono-old" } } }',
      },
      {
        'package.json':
          '{ "overrides": { "a": { "hono": "$hono" }, "b": { "hono": "$hono" } } }',
      },
      [],
    ),
    {
      message: `package.json overrides.a.hono
  migrated from 0.8.674: a version
  fresh: "$hono"
package.json overrides.b.hono
  migrated from 0.8.674: "$hono-old"
  fresh: "$hono"`,
    },
  );
});

void test.each(
  [
    'file:../',
    'link:../',
    'git+https://acme.dev/',
    'https://acme.dev/',
    'acme/',
  ],
  (source) =>
    test(`a dependency from another place of ${source} fails`, async () => {
      await assert.rejects(
        check(
          { 'package.json': `{ "dependencies": { "a": "${source}one" } }` },
          { 'package.json': `{ "dependencies": { "a": "${source}two" } }` },
          [],
        ),
        {
          message: `package.json dependencies.a
  migrated from 0.8.674: "${source}one"
  fresh: "${source}two"`,
        },
      );
    }),
);

test('the conditions of an export in another order fail', async () => {
  await assert.rejects(
    check(
      {
        'package.json':
          '{ "exports": { ".": { "default": "./a.js", "development": "./a.ts" } } }',
      },
      {
        'package.json':
          '{ "exports": { ".": { "development": "./a.ts", "default": "./a.js" } } }',
      },
      [],
    ),
    {
      message: `package.json exports.. conditions
  migrated from 0.8.674: default, development
  fresh: development, default`,
    },
  );
});

test('a line that an ignore file lacks fails', async () => {
  await assert.rejects(
    check(
      { '.gitignore': 'dist\n' },
      { '.gitignore': 'dist\n.nx/cache\n' },
      [],
    ),
    {
      message: `.gitignore line ".nx/cache"
  migrated from 0.8.674: (none)
  fresh: a line`,
    },
  );
});

void test.each(['.gitignore', 'a/.env'], (file) =>
  test(`a line held twice fails against one, in ${file}`, async () => {
    await assert.rejects(
      check({ [file]: 'one\ntwo\none\n' }, { [file]: 'one\ntwo\n' }, []),
      {
        message: `${file} line "one"
  migrated from 0.8.674: 2 lines
  fresh: a line`,
      },
    );
  }),
);

test('a secret that is empty in one env file and set in the other fails', async () => {
  await assert.rejects(
    check(
      { 'a/.env': 'BETTER_AUTH_SECRET=\n' },
      { 'a/.env': 'BETTER_AUTH_SECRET=abc\n' },
      [],
    ),
    {
      message: `a/.env line "BETTER_AUTH_SECRET="
  migrated from 0.8.674: a line
  fresh: (none)
a/.env line "BETTER_AUTH_SECRET=<generated>"
  migrated from 0.8.674: (none)
  fresh: a line`,
    },
  );
});

test('a line that a Dockerfile lacks fails with its count and its numbers', async () => {
  await assert.rejects(
    check(
      { 'a/Dockerfile': 'FROM node\nCMD ["node"]\n' },
      {
        'a/Dockerfile':
          'FROM node\nENV NODE_NO_WARNINGS=1\nCMD ["node"]\nENV NODE_NO_WARNINGS=1\n',
      },
      [],
    ),
    {
      message: `a/Dockerfile line "ENV NODE_NO_WARNINGS=1"
  migrated from 0.8.674: (none)
  fresh: 2 lines (line 2, 4)`,
    },
  );
});

test('a line of a source file that stands elsewhere fails with the shared lines it crossed and both numbers', async () => {
  await assert.rejects(
    check(
      { 'a.ts': 'one();\ntwo();\nthree();\n' },
      { 'a.ts': 'two();\nthree();\none();\n' },
      [],
    ),
    {
      message: `a.ts line "one();"
  migrated from 0.8.674: 0 shared lines down (line 1)
  fresh: 2 shared lines down (line 3)`,
    },
  );
});

void test.each(
  [
    { where: 'both trees', before: 'above();\n', after: 'above();\n' },
    { where: 'the migrated tree', before: 'above();\n', after: '' },
    { where: 'the fresh tree', before: '', after: 'above();\n' },
  ],
  ({ where, before, after }) =>
    test(`a new line at the top makes no accepted row out of date, in ${where}`, async () => {
      const found = await differences(
        new Map([['a.ts', `${before}moved();\none();\nold();\ntwo();\n`]]),
        new Map([['a.ts', `${after}one();\ntwo();\nmoved();\nnew();\n`]]),
      );

      assertOnlyAccepted(
        '0.8.674',
        found.filter(
          (difference) =>
            difference.kind === 'file' ||
            difference.place !== 'line "above();"',
        ),
        [
          {
            kind: 'place',
            file: 'a.ts',
            place: 'line "moved();"',
            migrated: '0 shared lines down',
            fresh: '2 shared lines down',
            why: 'the order has no effect',
          },
          {
            kind: 'place',
            file: 'a.ts',
            place: 'line "old();"',
            migrated: 'a line',
            fresh: undefined,
            why: 'written once',
          },
          {
            kind: 'place',
            file: 'a.ts',
            place: 'line "new();"',
            migrated: undefined,
            fresh: 'a line',
            why: 'written once',
          },
        ],
      );
    }),
);

test('a LICENSE with another holder fails, and its year is not printed', async () => {
  await assert.rejects(
    check(
      { LICENSE: 'MIT License\n\nCopyright (c) 2026 Acme\n' },
      { LICENSE: 'MIT License\n\nCopyright (c) 2027 Other\n' },
      [],
    ),
    {
      message: `LICENSE line "Copyright (c) <year> Acme"
  migrated from 0.8.674: a line (line 3)
  fresh: (none)
LICENSE line "Copyright (c) <year> Other"
  migrated from 0.8.674: (none)
  fresh: a line (line 3)`,
    },
  );
});

test('a year outside the copyright line of a LICENSE is compared', async () => {
  await assert.rejects(
    check(
      { LICENSE: 'Version 2.0, January 2004\n' },
      { LICENSE: 'Version 2.0, January 2005\n' },
      [],
    ),
    {
      message: `LICENSE line "Version 2.0, January 2004"
  migrated from 0.8.674: a line (line 1)
  fresh: (none)
LICENSE line "Version 2.0, January 2005"
  migrated from 0.8.674: (none)
  fresh: a line (line 1)`,
    },
  );
});

test('a file that only one tree has fails, whichever tree has it', async () => {
  await assert.rejects(
    check({ 'old.ts': 'old();\n' }, { 'new.ts': 'new();\n' }, []),
    {
      message: `old.ts whole file
  migrated from 0.8.674: a file
  fresh: (none)
new.ts whole file
  migrated from 0.8.674: (none)
  fresh: a file`,
    },
  );
});

test('each tree is formatted by its own .prettierrc', async () => {
  await assert.rejects(
    check(
      { '.prettierrc': '{ "singleQuote": true }', 'a.ts': 'a( "x" )' },
      { '.prettierrc': '{ "singleQuote": false }', 'a.ts': "a( 'x' )" },
      [],
    ),
    {
      message: `.prettierrc singleQuote
  migrated from 0.8.674: true
  fresh: false
a.ts line "a('x');"
  migrated from 0.8.674: a line (line 1)
  fresh: (none)
a.ts line "a(\\"x\\");"
  migrated from 0.8.674: (none)
  fresh: a line (line 1)`,
    },
  );
});

test('a source file that Prettier cannot read fails with its path', async () => {
  const prettierrc = { '.prettierrc': '{ "singleQuote": true }' };
  await assert.rejects(
    check(
      { ...prettierrc, 'a.ts': 'const = 1;\n' },
      { ...prettierrc, 'a.ts': 'const a = 1;\n' },
      [],
    ),
    { message: 'Prettier cannot read a.ts.' },
  );
});

test('an accepted row whose place or file is no difference fails', async () => {
  await assert.rejects(
    check(
      { 'nx.json': '{ "b": 1 }', 'b.ts': 'same();\n' },
      { 'nx.json': '{ "b": 1 }', 'b.ts': 'same();\n' },
      [
        {
          kind: 'place',
          file: 'nx.json',
          place: 'b',
          migrated: '1',
          fresh: '2',
          why: 'the repo owns it',
        },
        { kind: 'file', file: 'b.ts', onlyIn: 'fresh', why: 'written once' },
      ],
    ),
    {
      message: `nx.json b
  accepted, but it is no difference: the repo owns it
b.ts whole file
  accepted, but it is no difference: written once`,
    },
  );
});

test('an accepted row covers only its own file and its own place', async () => {
  await assert.rejects(
    check(
      { 'a.json': '{ "a": 1, "b": 1 }', 'b.json': '{ "a": 1 }' },
      { 'a.json': '{ "a": 2, "b": 2 }', 'b.json': '{ "a": 2 }' },
      [
        {
          kind: 'place',
          file: 'a.json',
          place: 'a',
          migrated: '1',
          fresh: '2',
          why: 'the repo owns it',
        },
      ],
    ),
    {
      message: `a.json b
  migrated from 0.8.674: 1
  fresh: 2
b.json a
  migrated from 0.8.674: 1
  fresh: 2`,
    },
  );
});

test('an accepted place with another migrated or fresh value fails as out of date', async () => {
  await assert.rejects(
    check({ 'nx.json': '{ "a": 3, "b": 1 }' }, { 'nx.json': '{ "a": 2 }' }, [
      {
        kind: 'place',
        file: 'nx.json',
        place: 'a',
        migrated: '1',
        fresh: '2',
        why: 'the repo owns it',
      },
      {
        kind: 'place',
        file: 'nx.json',
        place: 'b',
        migrated: '1',
        fresh: '2',
        why: 'written once',
      },
    ]),
    {
      message: `nx.json a
  migrated from 0.8.674: 3
  fresh: 2
  the accepted row is out of date, it states migrated: 1, fresh: 2 (the repo owns it)
nx.json b
  migrated from 0.8.674: 1
  fresh: (none)
  the accepted row is out of date, it states migrated: 1, fresh: 2 (written once)`,
    },
  );
});

test('an accepted file that the other tree now has with another content fails', async () => {
  await assert.rejects(
    check({ 'a.ts': 'wrong();\n' }, { 'a.ts': 'good();\n' }, [
      { kind: 'file', file: 'a.ts', onlyIn: 'fresh', why: 'written once' },
    ]),
    {
      message: `a.ts line "wrong();"
  migrated from 0.8.674: a line (line 1)
  fresh: (none)
a.ts line "good();"
  migrated from 0.8.674: (none)
  fresh: a line (line 1)
a.ts whole file
  accepted, but it is no difference: written once`,
    },
  );
});

test('an accepted file that only the other tree has fails as out of date', async () => {
  await assert.rejects(
    check({ 'a.ts': 'a();\n' }, {}, [
      { kind: 'file', file: 'a.ts', onlyIn: 'fresh', why: 'written once' },
    ]),
    {
      message: `a.ts whole file
  migrated from 0.8.674: a file
  fresh: (none)
  the accepted row is out of date, it states migrated: (none), fresh: a file (written once)`,
    },
  );
});

test('accepted places and accepted files cover their differences', async () => {
  await check(
    { 'nx.json': '{ "a": 1 }', 'b.ts': 'b();\n' },
    { 'nx.json': '{ "a": 2, "c": 1 }', 'c.ts': 'c();\n' },
    [
      {
        kind: 'place',
        file: 'nx.json',
        place: 'a',
        migrated: '1',
        fresh: '2',
        why: 'the repo owns it',
      },
      {
        kind: 'place',
        file: 'nx.json',
        place: 'c',
        migrated: undefined,
        fresh: '1',
        why: 'the repo owns it',
      },
      { kind: 'file', file: 'b.ts', onlyIn: 'migrated', why: 'written once' },
      { kind: 'file', file: 'c.ts', onlyIn: 'fresh', why: 'written once' },
    ],
  );
});

test('equal trees pass, whatever the key order of their JSON', async () => {
  await check(
    { 'a.ts': 'a();\n', '.prettierrc': '{ "tabWidth": 4, "semi": true }' },
    {
      'a.ts': 'a();\n',
      '.prettierrc': '{\n  "semi": true, "tabWidth": 4\n}\n',
    },
    [],
  );
});

test('source files that Prettier gives one layout pass, also when .prettierrc names the Tailwind plugin that this repo lacks', async () => {
  const prettierrc = {
    '.prettierrc': '{ "plugins": ["prettier-plugin-tailwindcss"] }',
  };
  await check(
    { ...prettierrc, 'a.ts': 'a( [1,\n2] )\n', 'b.yml': 'a: [ b ]\n' },
    { ...prettierrc, 'a.ts': 'a([1, 2]);\n', 'b.yml': 'a: [b]\n' },
    [],
  );
});

test('the services of compose.yml, and the profiles of an env file, in another order pass', async () => {
  await check(
    {
      'compose.yml':
        'services:\n  # A.\n  a:\n    image: a\n  b:\n    image: b\n',
      '.env': 'COMPOSE_PROFILES=a,b\n',
    },
    {
      'compose.yml':
        'services:\n  b:\n    image: b\n  # A.\n  a:\n    image: a\n',
      '.env': 'COMPOSE_PROFILES=b,a\n',
    },
    [],
  );
});

test('a value and a comment that compose.yml lacks, and a profile that an env file lacks, fail', async () => {
  await assert.rejects(
    check(
      {
        'compose.yml': 'services:\n  a:\n    image: a\n',
        '.env': 'COMPOSE_PROFILES=a\n',
      },
      {
        'compose.yml': 'services:\n  # A.\n  a:\n    image: b\n',
        '.env': 'COMPOSE_PROFILES=a,b\n',
      },
      [],
    ),
    {
      message: `compose.yml compose.services.a.image
  migrated from 0.8.674: "a"
  fresh: "b"
compose.yml line "# A."
  migrated from 0.8.674: (none)
  fresh: a line
.env line "COMPOSE_PROFILES=a"
  migrated from 0.8.674: a line
  fresh: (none)
.env line "COMPOSE_PROFILES=a,b"
  migrated from 0.8.674: (none)
  fresh: a line`,
    },
  );
});

test('the subpaths of exports in another order pass', async () => {
  await check(
    { 'package.json': '{ "exports": { ".": "./a.js", "./b": "./b.js" } }' },
    { 'package.json': '{ "exports": { "./b": "./b.js", ".": "./a.js" } }' },
    [],
  );
});

void test.each(['nx.json', 'a/project.json', 'a/package.json'], (file) =>
  test(`a target that differs only in its command or commands passes, in ${file}`, async () => {
    const target = (command: string) =>
      `{ "targets": { "serve": { "cache": false, ${command} } } }`;
    await check(
      { [file]: target('"command": "node a.ts"') },
      { [file]: target('"commands": ["node b.ts", "node c.ts"]') },
      [],
    );
  }),
);

test('a command outside the files that hold targets is compared', async () => {
  await assert.rejects(
    check(
      { '.claude/settings.json': '{ "hook": { "command": "a" } }' },
      { '.claude/settings.json': '{ "hook": { "command": "b" } }' },
      [],
    ),
    {
      message: `.claude/settings.json hook.command
  migrated from 0.8.674: "a"
  fresh: "b"`,
    },
  );
});

void test.each(['^2.0.0', '*', '>=1 <3'], (range) =>
  test(`a package.json that differs only in versions passes, with ${range}`, async () => {
    const manifest = (version: string) =>
      JSON.stringify({
        dependencies: { a: version, g: `npm:@acme/g@${version}` },
        devDependencies: { b: version, h: `workspace:${version}` },
        peerDependencies: { c: version },
        overrides: { d: version, e: { f: version } },
      });
    await check(
      { 'package.json': manifest('1.0.0') },
      { 'package.json': manifest(range) },
      [],
    );
  }),
);

test('an env file that differs only in the generated secret passes', async () => {
  await check(
    { 'a/.env': 'PORT=3000\nBETTER_AUTH_SECRET=one\n' },
    { 'a/.env': 'PORT=3000\nBETTER_AUTH_SECRET=two\n' },
    [],
  );
});

void test.each(['Copyright (c)', '   Copyright'], (copyright) =>
  test(`a LICENSE that differs only in the year of its line "${copyright}" passes`, async () => {
    await check(
      { LICENSE: `A License\n\n${copyright} 2026 Acme\n` },
      { LICENSE: `A License\n\n${copyright} 2027 Acme\n` },
      [],
    );
  }),
);

void test.each(
  ['.gitignore', 'a/.dockerignore', '.env', '.env.example'],
  (file) =>
    test(`the same lines in another order pass, in ${file}`, async () => {
      await check({ [file]: 'one\ntwo\n' }, { [file]: 'two\none\n' }, []);
    }),
);

void test.each(['.gitignore', 'a/.env', 'a/Dockerfile', 'a.ts'], (file) =>
  test(`more blank lines, or blank lines elsewhere, pass in ${file}`, async () => {
    await check(
      { [file]: 'one\n\ntwo\nthree\n\n' },
      { [file]: '\none\ntwo\n\n\nthree\n' },
      [],
    );
  }),
);

void test.each(
  [
    { holds: 'nothing', before: '', after: '' },
    { holds: 'only blank lines', before: '\n', after: '\n\n' },
  ],
  ({ holds, before, after }) =>
    test(`a file that holds ${holds} in both trees passes`, async () => {
      await check({ 'a/.gitkeep': before }, { 'a/.gitkeep': after }, []);
    }),
);

test('a blank line that a Markdown file lacks fails', async () => {
  await assert.rejects(
    check({ 'a.md': 'one\ntwo\n' }, { 'a.md': 'one\n\ntwo\n' }, []),
    {
      message: `a.md line ""
  migrated from 0.8.674: (none)
  fresh: a line (line 2)`,
    },
  );
});

void test.each(
  ['.gitignore', 'a/.env', 'a/.env.example', 'a/Dockerfile', 'a.md'],
  (file) =>
    test(`a last line without its newline fails, in ${file}`, async () => {
      await assert.rejects(
        check({ [file]: 'one\ntwo' }, { [file]: 'one\ntwo\n' }, []),
        {
          message: `${file} final newline
  migrated from 0.8.674: (none)
  fresh: a newline`,
        },
      );
    }),
);

void test.each(
  [
    { file: 'a.md', text: 'one' },
    { file: '.github/workflows/a.yml', text: 'on: push' },
  ],
  ({ file, text }) =>
    test(`a last line without its newline fails where Prettier would add it, in ${file}`, async () => {
      const prettierrc = { '.prettierrc': '{ "singleQuote": true }' };
      await assert.rejects(
        check(
          { ...prettierrc, [file]: text },
          { ...prettierrc, [file]: `${text}\n` },
          [],
        ),
        {
          message: `${file} final newline
  migrated from 0.8.674: (none)
  fresh: a newline`,
        },
      );
    }),
);

test('a line that crossed blank lines fails with its number in the file, and does not count them', async () => {
  await assert.rejects(
    check(
      { 'a/Dockerfile': 'moved\n\none\n\ntwo\n' },
      { 'a/Dockerfile': 'one\n\n\ntwo\n\nmoved\n' },
      [],
    ),
    {
      message: `a/Dockerfile line "moved"
  migrated from 0.8.674: 0 shared lines down (line 1)
  fresh: 2 shared lines down (line 6)`,
    },
  );
});

test('the migrations above a release run oldest first, then those with no version in the order of the file, and the release itself is not above', () => {
  const migration = (name: string, version?: string) => ({
    name,
    implementation: `./dist/migrations/${name}/${name}.js`,
    ...(version !== undefined && { version }),
  });

  const above = migrationsAbove('0.8.66', [
    migration('z-new'),
    migration('later', '0.8.100'),
    migration('sooner', '0.8.69'),
    migration('a-new'),
    migration('own', '0.8.66'),
    migration('older', '0.8.7'),
  ]);

  assert.deepEqual(above, [
    migration('sooner', '0.8.69'),
    migration('later', '0.8.100'),
    migration('z-new'),
    migration('a-new'),
  ]);
});

test('a workspace that the generators write now ends as it was, also after the migrations that no release has numbered', async () => {
  const newest = readMigrations()
    .flatMap(({ version }) => version ?? [])
    .toSorted(compare)
    .at(-1);
  if (newest === undefined) {
    throw new Error('migrations.json has no entry with a version');
  }
  const files = await fresh(initGenerator);

  const after = await migrated({ release: newest, files });

  assert.deepEqual(after, files);
});

test('no baseline is newer than 0.8.854, the last release whose migrations have their version in the source', async () => {
  const files = await readdir(
    join(import.meta.dirname, '..', 'migrations', 'baselines'),
  );

  const newer = files.filter((file) =>
    gt(basename(file, '.json').replace(/^.*-/, ''), '0.8.854'),
  );

  assert.deepEqual(
    newer,
    [],
    `${newer.join(', ')}: a baseline newer than 0.8.854 runs again the migrations that its release already has, because they have no version in migrations.json. Take a baseline of 0.8.854 or older.`,
  );
});

test('migrated runs the migrations above the release, and not the one of the release', async () => {
  const eslintConfig = `import zukhruf from '@zukhruf/eslint';

export default [...zukhruf.configs.react];
`;
  const files = new Map([
    ...(await fresh(initGenerator)),
    ['eslint.config.mjs', eslintConfig] as const,
  ]);

  const [from65, from66] = await Promise.all([
    migrated({ release: '0.8.65', files }),
    migrated({ release: '0.8.66', files }),
  ]);

  assert.match(from65.get('eslint.config.mjs') ?? '', /configs\['shadcn'\]/);
  assert.match(from66.get('eslint.config.mjs') ?? '', /configs\.react/);
});
