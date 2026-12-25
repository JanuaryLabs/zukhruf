import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import canonicalize from 'canonicalize';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import {
  type Input,
  LockFileError,
  Pipeline,
  type Reason,
  type RemovalPolicy,
  type Stage,
  UnknownTargetError,
} from './index.ts';

// The files of a stage that ranks a corpus. Its code imports a helper that
// imports a deeper module, a type from a file that does not exist (Node
// erases `import type`), and a package that depends on another package, which
// holds a data file and a native addon beside its manifest, and on an
// installed peer. Its optional binding and its development tool are not
// installed.
const files = {
  'code/stage.ts': [
    "import type { Missing } from './missing.ts';",
    "import { helper } from './helper.ts';",
    "import { p } from 'pkg';",
    'export const value: Missing | number = helper + p;',
    '',
  ].join('\n'),
  'code/helper.ts': [
    "import { deep } from './deep.ts';",
    'export const helper = deep;',
    '',
  ].join('\n'),
  'code/deep.ts': 'export const deep = 1;\n',
  'node_modules/pkg/package.json': JSON.stringify({
    name: 'pkg',
    version: '1.0.0',
    type: 'module',
    exports: './index.js',
    dependencies: { dep: '^2.0.0' },
    devDependencies: { tool: '^1.0.0' },
    optionalDependencies: { 'binding-x64': '^1.0.0' },
    peerDependencies: { peer: '^3.0.0' },
  }),
  'node_modules/pkg/index.js': 'export const p = 1;\n',
  'node_modules/peer/package.json': JSON.stringify({
    name: 'peer',
    version: '3.0.0',
  }),
  'node_modules/peer/index.js': 'export const peer = 1;\n',
  'node_modules/dep/package.json': JSON.stringify({
    name: 'dep',
    version: '2.0.0',
  }),
  'node_modules/dep/data.json': '{"weights":[1,2]}\n',
  'node_modules/dep/addon.node': 'addon',
  'data/in.txt': 'in',
  'corpus/a.jsonl': '{"id":"a"}\n',
  'out/result.txt': 'out',
} satisfies Readonly<Record<string, string>>;

function sha256(content: string): string {
  return `sha256:${hash('sha256', content)}`;
}

// The lock entry of a run of the stage over the files above, less its
// packages.
const entry = {
  removalPolicy: 'delete',
  definition: sha256('{"depth":1,"model":"bm25"}'),
  modules: {
    'code/deep.ts': sha256(files['code/deep.ts']),
    'code/helper.ts': sha256(files['code/helper.ts']),
    'code/stage.ts': sha256(files['code/stage.ts']),
  },
  inputs: {
    'corpus/a.jsonl': sha256(files['corpus/a.jsonl']),
    'data/in.txt': sha256('in'),
  },
  outputs: { 'out/result.txt': sha256('out') },
  formerOutputs: {},
};

// The fields of a package.json that the documented recipe leaves out.
const releaseFields = [
  'version',
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

// The fingerprint of an installed package, by the documented recipe (README,
// "How the package knows the code of a stage"): the sha256 of the JSON list
// of its files outside a node_modules folder, sorted by path, each with its
// sha256, and its package.json as canonical JSON without its release fields.
function installedBytes(
  folder: string,
  from: Readonly<Record<string, string>> = files,
): string {
  const listed = Object.entries(from)
    .filter(([path]) => path.startsWith(`${folder}/`))
    .map(([path, content]) => ({
      shown: path.slice(folder.length + 1),
      content,
    }))
    .filter(({ shown }) => !shown.split('/').includes('node_modules'))
    .sort((a, b) => (a.shown < b.shown ? -1 : 1))
    .map(({ shown, content }) => [
      shown,
      sha256(shown === 'package.json' ? keptManifest(content) : content),
    ]);
  return sha256(JSON.stringify(listed));
}

// The canonical JSON of a package.json without its release fields.
function keptManifest(content: string): string {
  const kept = canonicalize(
    Object.fromEntries(
      Object.entries(record(JSON.parse(content))).filter(
        ([field]) => !releaseFields.includes(field),
      ),
    ),
  );
  if (kept === undefined) throw new TypeError('The manifest has no JSON');
  return kept;
}

// The fields of a value that must be an object (copied in run.test.ts).
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null)
    throw new TypeError(`${String(value)} is not an object`);
  return { ...value };
}

// A package's reason for a byte change: the installed bytes before and after
// the edit, and its version.
function modified(
  name: string,
  version: string,
  edit: Readonly<Record<string, string>>,
): Reason {
  const folder = `node_modules/${name}`;
  return {
    kind: 'package',
    name,
    change: 'modified',
    before: installedBytes(folder),
    after: installedBytes(folder, { ...files, ...edit }),
    version,
  };
}

const pkgEdit = { 'node_modules/pkg/index.js': 'export const p = 2;\n' };
const dataEdit = { 'node_modules/dep/data.json': '{"weights":[1,3]}\n' };
const addonEdit = { 'node_modules/dep/addon.node': 'addon, rebuilt' };
const peerEdit = { 'node_modules/peer/index.js': 'export const peer = 2;\n' };

// The entry that a run of the stage over the files above records, in the
// documented form of the lock (README, "Commit the lock file").
const recorded = {
  ...entry,
  packages: {
    dep: installedBytes('node_modules/dep'),
    peer: installedBytes('node_modules/peer'),
    pkg: installedBytes('node_modules/pkg'),
  },
};

async function write(
  root: string,
  written: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [path, content] of Object.entries(written)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

async function writeLock(root: string, lock: unknown): Promise<void> {
  await write(root, { 'incremental.lock.json': JSON.stringify(lock) });
}

function stage(
  root: string,
  name: string,
  declared: {
    readonly inputs?: readonly Input[];
    readonly outputs?: readonly string[];
    readonly trigger?: Stage['trigger'];
    readonly removalPolicy?: RemovalPolicy;
    readonly definition?: { readonly [key: string]: number | string };
  } = {},
): Stage {
  return {
    name,
    trigger: declared.trigger ?? 'automatic',
    removalPolicy: declared.removalPolicy ?? 'delete',
    inputs: declared.inputs ?? [
      'data/in.txt',
      { glob: 'corpus/*.jsonl', exclude: ['corpus/draft-*.jsonl'] },
    ],
    outputs: declared.outputs ?? ['out'],
    definition: declared.definition ?? { model: 'bm25', depth: 1 },
    code: [pathToFileURL(join(root, 'code/stage.ts'))],
    run: () => Promise.reject(new Error(`plan ran "${name}"`)),
  };
}

function pipeline(root: string, stages: readonly Stage[]): Pipeline {
  return new Pipeline({
    root,
    lock: 'incremental.lock.json',
    stages,
  });
}

// Runs the stage once with work that writes nothing: its output is in the
// files already. The lock then holds the entry of that run.
async function runOnce(root: string): Promise<void> {
  await Array.fromAsync(
    pipeline(root, [{ ...stage(root, 'rank'), run: async () => {} }]).run(),
  );
}

test('a run records each package by the sha256 of its installed bytes, in lock format 3', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });

  // Act
  await runOnce(root.path);

  // Assert
  assert.deepEqual(
    JSON.parse(
      await readFile(join(root.path, 'incremental.lock.json'), 'utf8'),
    ),
    { version: 3, stages: { rank: recorded } },
  );
});

test('a stage whose lock entry matches its files is skipped', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  await runOnce(root.path);

  // Act
  const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

  // Assert
  assert.deepEqual(plan.toJSON(), {
    steps: [{ action: 'skip', stage: 'rank', trigger: 'automatic' }],
  });
});

test('a plan with no lock file says never run and writes nothing', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });

  // Act
  const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

  // Assert
  assert.deepEqual(plan.steps, [
    {
      action: 'run',
      stage: 'rank',
      trigger: 'automatic',
      reasons: [{ kind: 'never-run' }],
    },
  ]);
  assert.deepEqual((await readdir(root.path)).sort(), [
    'code',
    'corpus',
    'data',
    'node_modules',
    'out',
  ]);
});

void test.each(
  [
    {
      reason: 'never-run: the lock has no entry for the stage',
      lock: { version: 3, stages: {} },
      expected: [{ kind: 'never-run' }],
    },
    {
      reason: 'definition: the definition has another canonical JSON',
      definition: { depth: 2, model: 'bm25' },
      expected: [{ kind: 'definition' }],
    },
    {
      reason: 'module: an import two levels deep is modified',
      edit: { 'code/deep.ts': 'export const deep = 2;\n' },
      expected: [{ kind: 'module', path: 'code/deep.ts', change: 'modified' }],
    },
    {
      reason: 'module: a new import is new',
      edit: {
        'code/extra.ts': 'export const extra = 1;\n',
        'code/helper.ts': `import './extra.ts';\n${files['code/helper.ts']}`,
      },
      expected: [
        { kind: 'module', path: 'code/extra.ts', change: 'new' },
        { kind: 'module', path: 'code/helper.ts', change: 'modified' },
      ],
    },
    {
      reason:
        'package: a module of a package changed one byte at the same version',
      edit: pkgEdit,
      expected: [modified('pkg', '1.0.0', pkgEdit)],
    },
    {
      reason: 'package: a data file of a package under a package is modified',
      edit: dataEdit,
      expected: [modified('dep', '2.0.0', dataEdit)],
    },
    {
      reason:
        'package: a native addon of a package under a package is modified',
      edit: addonEdit,
      expected: [modified('dep', '2.0.0', addonEdit)],
    },
    {
      reason: 'package: an installed peer dependency of a package is modified',
      edit: peerEdit,
      expected: [modified('peer', '3.0.0', peerEdit)],
    },
    {
      reason: 'package: a package the lock does not have is new',
      lock: {
        version: 3,
        stages: {
          rank: {
            ...recorded,
            packages: { ...recorded.packages, dep: undefined },
          },
        },
      },
      expected: [
        {
          kind: 'package',
          name: 'dep',
          change: 'new',
          after: installedBytes('node_modules/dep'),
          version: '2.0.0',
        },
      ],
    },
    {
      reason: 'package: a package the closure no longer reaches is deleted',
      lock: {
        version: 3,
        stages: {
          rank: {
            ...recorded,
            packages: { ...recorded.packages, old: sha256('old') },
          },
        },
      },
      expected: [
        {
          kind: 'package',
          name: 'old',
          change: 'deleted',
          before: sha256('old'),
        },
      ],
    },
    {
      reason: 'untracked-code: an import() of an expression',
      edit: {
        'code/deep.ts': `${files['code/deep.ts']}export const load = (name: string) => import(name);\n`,
      },
      expected: [
        { kind: 'module', path: 'code/deep.ts', change: 'modified' },
        {
          kind: 'untracked-code',
          module: 'code/deep.ts',
          specifier: 'name',
          why: 'dynamic',
        },
      ],
    },
    {
      reason: 'untracked-code: a specifier that does not resolve',
      edit: {
        'code/deep.ts': `import 'not-installed';\n${files['code/deep.ts']}`,
      },
      expected: [
        { kind: 'module', path: 'code/deep.ts', change: 'modified' },
        {
          kind: 'untracked-code',
          module: 'code/deep.ts',
          specifier: 'not-installed',
          why: 'unresolved',
        },
      ],
    },
    {
      reason: 'untracked-code: a URL that is not a file',
      edit: {
        'code/deep.ts': `import 'https://example.com/a.js';\n${files['code/deep.ts']}`,
      },
      expected: [
        { kind: 'module', path: 'code/deep.ts', change: 'modified' },
        {
          kind: 'untracked-code',
          module: 'code/deep.ts',
          specifier: 'https://example.com/a.js',
          why: 'not-a-file',
        },
      ],
    },
    {
      reason: 'input: an input file is modified',
      edit: { 'data/in.txt': 'in, edited' },
      expected: [{ kind: 'input', path: 'data/in.txt', change: 'modified' }],
    },
    {
      reason: 'input: an input file is deleted',
      remove: ['data/in.txt'],
      expected: [{ kind: 'input', path: 'data/in.txt', change: 'deleted' }],
    },
    {
      reason: 'input: a glob gains a file',
      edit: { 'corpus/b.jsonl': '{"id":"b"}\n' },
      expected: [{ kind: 'input', path: 'corpus/b.jsonl', change: 'new' }],
    },
    {
      reason: 'output: an output file is modified',
      edit: { 'out/result.txt': 'out, edited' },
      expected: [
        { kind: 'output', path: 'out/result.txt', change: 'modified' },
      ],
    },
    {
      reason: 'output: an output file is deleted',
      remove: ['out/result.txt'],
      expected: [{ kind: 'output', path: 'out/result.txt', change: 'deleted' }],
    },
    {
      reason: 'every reason at once, in the order of the lock entry',
      definition: { depth: 3, model: 'bm25' },
      edit: { 'code/deep.ts': 'export const deep = 3;\n', 'data/in.txt': '!' },
      remove: ['out/result.txt'],
      expected: [
        { kind: 'definition' },
        { kind: 'module', path: 'code/deep.ts', change: 'modified' },
        { kind: 'input', path: 'data/in.txt', change: 'modified' },
        { kind: 'output', path: 'out/result.txt', change: 'deleted' },
      ],
    },
  ] satisfies readonly {
    reason: string;
    lock?: unknown;
    definition?: { readonly [key: string]: number | string };
    edit?: Readonly<Record<string, string>>;
    remove?: readonly string[];
    expected: readonly Reason[];
  }[],
  (row) =>
    test(`a stage is stale with ${row.reason}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      if ('lock' in row) await writeLock(root.path, row.lock);
      else await runOnce(root.path);
      await write(root.path, 'edit' in row ? row.edit : {});
      for (const path of 'remove' in row ? row.remove : [])
        await rm(join(root.path, path));
      const declared =
        'definition' in row ? { definition: row.definition } : {};

      // Act
      const plan = await pipeline(root.path, [
        stage(root.path, 'rank', declared),
      ]).plan();

      // Assert
      assert.deepEqual(plan.steps, [
        {
          action: 'run',
          stage: 'rank',
          trigger: 'automatic',
          reasons: row.expected,
        },
      ]);
    }),
);

void test.each(
  [
    {
      change: 'a file that the glob excludes',
      edit: { 'corpus/draft-1.jsonl': '{"id":"draft"}\n' },
    },
    {
      change: 'a file beside the glob that it does not match',
      edit: { 'corpus/notes.txt': 'notes' },
    },
    {
      change:
        'a release that bumps the version and every dependency range of each package, with the same files',
      edit: {
        'node_modules/pkg/package.json': JSON.stringify({
          name: 'pkg',
          version: '1.1.0',
          type: 'module',
          exports: './index.js',
          dependencies: { dep: '^2.1.0' },
          devDependencies: { tool: '^1.1.0' },
          optionalDependencies: { 'binding-x64': '^1.1.0' },
          peerDependencies: { peer: '^3.1.0' },
        }),
        'node_modules/dep/package.json': JSON.stringify({
          name: 'dep',
          version: '2.1.0',
        }),
        'node_modules/peer/package.json': JSON.stringify({
          name: 'peer',
          version: '3.1.0',
        }),
      },
    },
    {
      change: 'an optional dependency, which is not walked, is installed',
      edit: {
        'node_modules/binding-x64/package.json': JSON.stringify({
          name: 'binding-x64',
          version: '1.0.0',
        }),
        'node_modules/binding-x64/binding.node': 'binding',
      },
    },
    {
      change: "a file in a package's own node_modules folder",
      edit: { 'node_modules/pkg/node_modules/stray/index.js': 'stray' },
    },
  ],
  ({ change, edit }) =>
    test(`a stage stays up to date after ${change} is written`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      await runOnce(root.path);
      await write(root.path, edit);

      // Act
      const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

      // Assert
      assert.deepEqual(plan.steps, [
        { action: 'skip', stage: 'rank', trigger: 'automatic' },
      ]);
    }),
);

// Plans the stage over root in a process of its own, where one property of
// the runtime reports another value: the tests of this file run at the same
// time (ADR 0026 of packages/nx), so only that process may see the value. It
// changes after the package loads, as the in-process change did: a native
// binding that the package loads picks its file by the platform. The
// definition is source, so that it reads the runtime of that process.
function planIn(
  root: string,
  runtime: {
    readonly holder: 'process' | 'process.versions';
    readonly property: string;
    readonly value: string;
  },
  definition: string,
): NodeCommand {
  const property = JSON.stringify(runtime.property);
  return new NodeCommand(
    `
    import { Pipeline } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    Object.defineProperty(${runtime.holder}, ${property}, {
      ...Object.getOwnPropertyDescriptor(${runtime.holder}, ${property}),
      value: ${JSON.stringify(runtime.value)},
    });
    const declared = ${JSON.stringify(stage(root, 'rank'))};
    const plan = await new Pipeline({
      root: ${JSON.stringify(root)},
      lock: 'incremental.lock.json',
      stages: [{
        ...declared,
        definition: ${definition},
        code: declared.code.map((href) => new URL(href)),
        run: () => Promise.reject(new Error('plan ran "rank"')),
      }],
    }).plan();
    process.stdout.write(JSON.stringify(plan.steps));
  `,
    { name: 'runtime', env: process.env, clock: globalThis },
  );
}

void test.each(
  [
    {
      runtime: "Node's version",
      holder: 'process',
      property: 'version',
      value: 'v20.0.0',
    },
    {
      runtime: 'the platform',
      holder: 'process',
      property: 'platform',
      value: 'aix',
    },
    {
      runtime: 'the architecture',
      holder: 'process',
      property: 'arch',
      value: 'ppc64',
    },
  ] as const,
  ({ runtime, holder, property, value }) =>
    test(`a stage stays up to date when ${runtime} differs from the run that wrote the lock`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      await runOnce(root.path);

      // Act
      const completed = await planIn(
        root.path,
        { holder, property, value },
        "{ model: 'bm25', depth: 1 }",
      ).run();

      // Assert
      assert.equal(completed.exitCode, 0, completed.output);
      assert.deepEqual(JSON.parse(completed.stdout), [
        { action: 'skip', stage: 'rank', trigger: 'automatic' },
      ]);
    }),
);

void test.each(
  [
    {
      runtime: "Node's major version",
      holder: 'process.versions',
      property: 'node',
      value: '20.0.0',
    },
    {
      runtime: 'the platform',
      holder: 'process',
      property: 'platform',
      value: 'aix',
    },
  ] as const,
  ({ runtime, holder, property, value }) =>
    test(`a stage that puts ${runtime} in its definition is stale when it changes`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      await Array.fromAsync(
        pipeline(root.path, [
          {
            ...stage(root.path, 'rank', {
              definition: {
                model: 'bm25',
                node: process.versions.node.replace(/\..*$/, ''),
                platform: process.platform,
              },
            }),
            run: async () => {},
          },
        ]).run(),
      );

      // Act
      const completed = await planIn(
        root.path,
        { holder, property, value },
        "{ model: 'bm25', node: process.versions.node.split('.')[0], platform: process.platform }",
      ).run();

      // Assert
      assert.equal(completed.exitCode, 0, completed.output);
      assert.deepEqual(JSON.parse(completed.stdout), [
        {
          action: 'run',
          stage: 'rank',
          trigger: 'automatic',
          reasons: [{ kind: 'definition' }],
        },
      ]);
    }),
);

// The entry of the stage rank in the lock that a run wrote.
async function rankEntry(root: string): Promise<Record<string, unknown>> {
  const lock = record(
    JSON.parse(await readFile(join(root, 'incremental.lock.json'), 'utf8')),
  );
  return record(record(lock['stages'])['rank']);
}

// The fingerprint that the lock of a run records for the package dep.
async function depFingerprint(root: string): Promise<unknown> {
  return record((await rankEntry(root))['packages'])['dep'];
}

test('two installed copies of one package are one key, with their fingerprints sorted and joined', async () => {
  // Arrange
  const copies = {
    ...files,
    'code/stage.ts': [
      "import { p } from 'pkg';",
      "import { o } from 'other';",
      'export const value = p + o;',
      '',
    ].join('\n'),
    'node_modules/other/package.json': JSON.stringify({
      name: 'other',
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
      dependencies: { dep: '^1.0.0' },
    }),
    'node_modules/other/index.js': 'export const o = 1;\n',
    'node_modules/other/node_modules/dep/package.json': JSON.stringify({
      name: 'dep',
      version: '1.0.0',
    }),
    'node_modules/other/node_modules/dep/index.js': 'export const d = 1;\n',
  };
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: copies,
  });

  // Act
  await runOnce(root.path);

  // Assert
  assert.equal(
    await depFingerprint(root.path),
    [
      installedBytes('node_modules/dep', copies),
      installedBytes('node_modules/other/node_modules/dep', copies),
    ]
      .sort()
      .join(', '),
  );
});

test('a symbolic link inside a package is recorded by its text: a link to another target makes the stage stale', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: { ...files, 'node_modules/dep/model-a.bin': 'a' },
  });
  await symlink('model-a.bin', join(root.path, 'node_modules/dep/model.bin'));
  await runOnce(root.path);
  const before = await depFingerprint(root.path);
  await rm(join(root.path, 'node_modules/dep/model.bin'));
  await symlink('model-b.bin', join(root.path, 'node_modules/dep/model.bin'));
  // The lock of a run over the new link, to read the fingerprint after.
  const fingerprintAfter = async () => {
    await using after = await new TemporaryFiles().directory('incremental-', {
      files: { ...files, 'node_modules/dep/model-a.bin': 'a' },
    });
    await symlink(
      'model-b.bin',
      join(after.path, 'node_modules/dep/model.bin'),
    );
    await runOnce(after.path);
    return await depFingerprint(after.path);
  };

  // Act
  const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

  // Assert
  assert.deepEqual(plan.steps, [
    {
      action: 'run',
      stage: 'rank',
      trigger: 'automatic',
      reasons: [
        {
          kind: 'package',
          name: 'dep',
          change: 'modified',
          before,
          after: await fingerprintAfter(),
          version: '2.0.0',
        },
      ],
    },
  ]);
});

// 'café' in Latin-1: a name that is not UTF-8, and what Node decodes it to.
const latin1 = Buffer.from('caf\xe9', 'latin1');
const decoded = latin1.toString();
const anyBytes = {
  skip:
    process.platform === 'linux'
      ? false
      : 'the disk of macOS and of Windows holds no name that is not UTF-8',
};

void test.each(
  [
    { found: 'a folder input', input: 'corpus' },
    { found: 'a glob', input: { glob: 'corpus/*' } },
  ],
  ({ found, input }) =>
    test(
      `plan refuses a file of ${found} whose name is not UTF-8, also beside a file with the decoded name`,
      anyBytes,
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory(
          'incremental-',
          { files: { ...files, [`corpus/${decoded}`]: 'another file' } },
        );
        await runOnce(root.path);
        await writeFile(
          Buffer.concat([Buffer.from(join(root.path, 'corpus/')), latin1]),
          'raw',
        );
        const planned = pipeline(root.path, [
          stage(root.path, 'rank', { inputs: [input] }),
        ]);

        // Act, Assert
        await assert.rejects(planned.plan(), {
          name: 'DiskNameError',
          message: `The path "${join(root.path, 'corpus', decoded)}" on the disk is not UTF-8, so it cannot be recorded: give each file and folder on it a UTF-8 name, then run again`,
        });
      },
    ),
);

test(
  'plan and run refuse a module behind a link to a folder whose name is not UTF-8, also beside a folder with the decoded name',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('incremental-', {
      files: {
        ...files,
        'code/helper.ts': "export { deep as helper } from './lib/deep.ts';\n",
        'code/lib/deep.ts': files['code/deep.ts'],
      },
    });
    await runOnce(root.path);
    const lib = join(root.path, 'code/lib');
    await rename(
      lib,
      Buffer.concat([Buffer.from(join(root.path, 'code/')), latin1]),
    );
    await symlink(latin1, lib);
    await write(root.path, {
      [`code/${decoded}/deep.ts`]: files['code/deep.ts'],
    });
    const refused = {
      name: 'DiskNameError',
      shown: join(root.path, 'code', decoded, 'deep.ts'),
    };

    // Act, Assert
    await assert.rejects(
      pipeline(root.path, [stage(root.path, 'rank')]).plan(),
      refused,
    );
    await assert.rejects(runOnce(root.path), refused);
  },
);

test('a glob matches a file whose real name has U+FFFD', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  await runOnce(root.path);
  await write(root.path, { 'corpus/\ufffd.jsonl': '{}\n' });

  // Act
  const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

  // Assert
  assert.deepEqual(plan.steps, [
    {
      action: 'run',
      stage: 'rank',
      trigger: 'automatic',
      reasons: [{ kind: 'input', path: 'corpus/\ufffd.jsonl', change: 'new' }],
    },
  ]);
});

test(
  'a symbolic link inside a package whose text is not UTF-8 is recorded by its bytes: other bytes make the stage stale',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('incremental-', {
      files,
    });
    const model = join(root.path, 'node_modules/dep/model.bin');
    await symlink(latin1, model);
    await runOnce(root.path);
    await rm(model);
    await symlink(Buffer.from('caf\xe8', 'latin1'), model);

    // Act
    const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

    // Assert
    assert.deepEqual(
      plan.steps.map(({ action }) => action),
      ['run'],
    );
  },
);

test('a reason names the version installed now, and none for a package no longer reached', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  await writeLock(root.path, {
    version: 3,
    stages: {
      rank: {
        ...recorded,
        packages: {
          ...recorded.packages,
          old: sha256('old'),
          pkg: sha256('pkg before'),
        },
      },
    },
  });

  // Act
  const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

  // Assert
  assert.equal(
    plan.toString(),
    'rank: run (automatic): package pkg@1.0.0 modified, package old deleted',
  );
});

test('a stage that reads its own earlier outputs is stale when one is edited or deleted', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: {
      ...files,
      'judgments/q1.json': '{"q1":1}',
      'judgments/q2.json': '{"q2":0}',
    },
  });
  const judge = stage(root.path, 'judge', {
    trigger: 'manual',
    removalPolicy: 'retain',
    inputs: ['data/in.txt'],
    outputs: ['judgments'],
  });
  await writeLock(root.path, {
    version: 3,
    stages: {
      judge: {
        ...recorded,
        inputs: { 'data/in.txt': sha256('in') },
        outputs: {
          'judgments/q1.json': sha256('{"q1":1}'),
          'judgments/q2.json': sha256('{"q2":0}'),
        },
      },
    },
  });
  await write(root.path, { 'judgments/q1.json': '{"q1":2}' });
  await rm(join(root.path, 'judgments/q2.json'));

  // Act
  const plan = await pipeline(root.path, [judge]).plan({
    targets: ['judge'],
  });

  // Assert
  assert.deepEqual(plan.steps, [
    {
      action: 'run',
      stage: 'judge',
      trigger: 'manual',
      reasons: [
        { kind: 'output', path: 'judgments/q1.json', change: 'modified' },
        { kind: 'output', path: 'judgments/q2.json', change: 'deleted' },
      ],
    },
  ]);
});

test('a stage downstream of one that will run is stale with upstream', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: { ...files, 'scores/s.txt': 'score' },
  });
  const score = stage(root.path, 'score', {
    inputs: ['out/result.txt'],
    outputs: ['scores'],
  });
  await writeLock(root.path, {
    version: 3,
    stages: {
      score: {
        ...recorded,
        inputs: { 'out/result.txt': sha256('out') },
        outputs: { 'scores/s.txt': sha256('score') },
      },
    },
  });

  // Act
  const plan = await pipeline(root.path, [
    score,
    stage(root.path, 'rank'),
  ]).plan();

  // Assert
  assert.deepEqual(plan.steps, [
    {
      action: 'run',
      stage: 'rank',
      trigger: 'automatic',
      reasons: [{ kind: 'never-run' }],
    },
    {
      action: 'run',
      stage: 'score',
      trigger: 'automatic',
      reasons: [{ kind: 'upstream', stage: 'rank' }],
    },
  ]);
});

// rank -> judge (manual) -> score, and report beside them.
function evaluation(root: string): Stage[] {
  return [
    stage(root, 'report', { inputs: ['scores'], outputs: ['report.md'] }),
    stage(root, 'score', { inputs: ['judgments'], outputs: ['scores'] }),
    stage(root, 'judge', {
      trigger: 'manual',
      removalPolicy: 'retain',
      inputs: ['runs'],
      outputs: ['judgments'],
    }),
    stage(root, 'rank', { inputs: ['corpus'], outputs: ['runs'] }),
    stage(root, 'lint', { inputs: ['code'], outputs: ['lint.txt'] }),
  ];
}

void test.each(
  [
    {
      selection:
        'no selection selects every automatic stage and holds each manual one',
      targets: undefined,
      expected: [
        ['rank', 'run'],
        ['judge', 'hold'],
        ['score', 'run'],
        ['report', 'run'],
        ['lint', 'run'],
      ],
    },
    {
      selection:
        'a target selects its automatic upstream, holds a manual one, and not through it',
      targets: ['score'],
      expected: [
        ['judge', 'hold'],
        ['score', 'run'],
      ],
    },
    {
      selection: 'a manual target runs after its automatic upstream',
      targets: ['judge'],
      expected: [
        ['rank', 'run'],
        ['judge', 'run'],
      ],
    },
    {
      selection: 'nothing downstream of a target is selected',
      targets: ['rank'],
      expected: [['rank', 'run']],
    },
  ] satisfies readonly {
    selection: string;
    targets: readonly [string, ...string[]] | undefined;
    expected: readonly (readonly [string, string])[];
  }[],
  ({ selection, targets, expected }) =>
    test(`the selection: ${selection}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });

      // Act
      const plan = await pipeline(root.path, evaluation(root.path)).plan(
        targets === undefined ? {} : { targets },
      );

      // Assert
      assert.deepEqual(
        plan.steps.map((step) => [step.stage, step.action]),
        expected,
      );
    }),
);

test('a target that names no stage is an UnknownTargetError with the known stages', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-');

  // Act
  const planned = pipeline(root.path, evaluation(root.path)).plan({
    targets: ['rank', 'scor'],
  });

  // Assert
  await assert.rejects(planned, (error) => {
    assert.ok(error instanceof UnknownTargetError);
    assert.equal(error.target, 'scor');
    assert.deepEqual(error.known, ['report', 'score', 'judge', 'rank', 'lint']);
    return true;
  });
});

void test.each(
  [
    { lock: 'not JSON', text: '{"version": 3,', problem: 'is not JSON' },
    { lock: 'a JSON array', text: '[]', problem: 'has no numeric "version"' },
    {
      lock: 'a lock with no stages',
      text: '{"version":3}',
      problem: 'has no "stages" object',
    },
    {
      lock: 'a stage entry that is a number',
      text: '{"version":3,"stages":{"rank":1}}',
      problem: 'has a stage "rank" that is not an object',
    },
    {
      lock: 'a stage entry with a number for a module',
      text: JSON.stringify({
        version: 3,
        stages: { rank: { ...recorded, modules: { 'code/stage.ts': 1 } } },
      }),
      problem: 'has a stage "rank" whose "modules" is not an object of strings',
    },
  ],
  ({ lock, text, problem }) =>
    test(`a plan over ${lock} is a LockFileError that says the problem and the remedy`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files: { ...files, 'incremental.lock.json': text },
      });

      // Act
      const planned = pipeline(root.path, [stage(root.path, 'rank')]).plan();

      // Assert
      await assert.rejects(planned, (error) => {
        assert.ok(error instanceof LockFileError);
        assert.equal(error.path, 'incremental.lock.json');
        assert.equal(
          error.message,
          `The lock file incremental.lock.json ${problem}: restore it from version control, or delete it, and every stage runs again`,
        );
        return true;
      });
    }),
);

test('a plan with a lock path through a file rejects with ENOTDIR', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: { ...files, plain: 'a file' },
  });

  // Act
  const planned = new Pipeline({
    root: root.path,
    lock: 'plain/incremental.lock.json',
    stages: [stage(root.path, 'rank')],
  }).plan();

  // Assert
  await assert.rejects(planned, { code: 'ENOTDIR' });
});

test('a plan reads as one line for each step, and as JSON', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: {
      ...files,
      'judgments/q1.json': '{"q1":1}',
      'runs/rank.txt': 'run',
    },
  });
  await writeLock(root.path, {
    version: 3,
    stages: {
      rank: {
        ...recorded,
        inputs: { 'corpus/a.jsonl': entry.inputs['corpus/a.jsonl'] },
        outputs: { 'runs/rank.txt': sha256('run') },
        packages: { ...recorded.packages, dep: sha256('dep before') },
      },
      judge: {
        ...recorded,
        inputs: { 'runs/rank.txt': sha256('run') },
        outputs: { 'judgments/q1.json': sha256('{"q1":1}') },
      },
    },
  });

  // Act
  const plan = await pipeline(root.path, evaluation(root.path)).plan();

  // Assert
  assert.equal(
    plan.toString(),
    [
      'rank: run (automatic): package dep@2.0.0 modified',
      'judge: hold (manual): stale: upstream "rank"',
      'score: run (automatic): never run',
      'report: run (automatic): never run, upstream "score"',
      'lint: run (automatic): never run',
    ].join('\n'),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(plan)), {
    steps: [
      {
        action: 'run',
        stage: 'rank',
        trigger: 'automatic',
        reasons: [
          {
            kind: 'package',
            name: 'dep',
            change: 'modified',
            before: sha256('dep before'),
            after: installedBytes('node_modules/dep'),
            version: '2.0.0',
          },
        ],
      },
      {
        action: 'hold',
        stage: 'judge',
        trigger: 'manual',
        status: {
          state: 'stale',
          reasons: [{ kind: 'upstream', stage: 'rank' }],
        },
      },
      {
        action: 'run',
        stage: 'score',
        trigger: 'automatic',
        reasons: [{ kind: 'never-run' }],
      },
      {
        action: 'run',
        stage: 'report',
        trigger: 'automatic',
        reasons: [{ kind: 'never-run' }, { kind: 'upstream', stage: 'score' }],
      },
      {
        action: 'run',
        stage: 'lint',
        trigger: 'automatic',
        reasons: [{ kind: 'never-run' }],
      },
    ],
  });
});

// A stage whose code imports a workspace package, linked into node_modules,
// that exports its source under a custom condition and its build otherwise.
const workspace: Readonly<Record<string, string>> = {
  'code/stage.ts': "import { lib } from 'lib';\nexport const value = lib;\n",
  'packages/lib/package.json': JSON.stringify({
    name: 'lib',
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': { 'lib-source': './src/index.ts', default: './dist/index.js' },
    },
  }),
  'packages/lib/src/index.ts': 'export const lib: number = 1;\n',
  'packages/lib/dist/index.js': 'export const lib = 1;\n',
  'out/result.txt': 'out',
};

// Runs the stage once in a process of its own, with the given Node.js flags.
function runIn(root: string, nodeOptions: readonly string[]): NodeCommand {
  return new NodeCommand(
    `
    import { Pipeline } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    await Array.fromAsync(new Pipeline({
      root: ${JSON.stringify(root)},
      lock: 'incremental.lock.json',
      stages: [{
        name: 'rank',
        trigger: 'automatic',
        removalPolicy: 'delete',
        inputs: [],
        outputs: ['out'],
        definition: null,
        code: [new URL(${JSON.stringify(pathToFileURL(join(root, 'code/stage.ts')).href)})],
        run: async () => {},
      }],
    }).run());
  `,
    { name: 'conditions', nodeOptions, env: process.env, clock: globalThis },
  );
}

void test.each(
  [
    { flags: ['-C', 'lib-source'], module: 'packages/lib/src/index.ts' },
    { flags: [], module: 'packages/lib/dist/index.js' },
  ],
  ({ flags, module }) =>
    test(`a run of a process with flags [${flags.join(' ')}] records the module that its conditions resolve, ${module}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files: workspace,
      });
      await mkdir(join(root.path, 'node_modules'));
      await symlink('../packages/lib', join(root.path, 'node_modules/lib'));

      // Act
      const completed = await runIn(root.path, flags).run();

      // Assert
      assert.equal(completed.exitCode, 0, completed.output);
      const { modules } = await rankEntry(root.path);
      assert.deepEqual(Object.keys(record(modules)), ['code/stage.ts', module]);
    }),
);
