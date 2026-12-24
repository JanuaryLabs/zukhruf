import assert from 'node:assert/strict';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { ExitError, StartError } from '@zukhruf/process';

import { type Finding, Spotlight } from './index.ts';

const volume = '/System/Volumes/Data';

/** The query of `mdfind`: each name suffix that can make a candidate, in any case. */
const query = [
  '.gguf',
  '.ggml',
  '.safetensors',
  '.onnx',
  '.ort',
  '.onnx_data',
  '.onnx.data',
  '.pt',
  '.pth',
  '.ckpt',
  '.tflite',
  '.litertlm',
  '.h5',
  '.hdf5',
  '.keras',
  '.mlmodel',
  '.bin',
  '.dat',
  '.model',
  '.weights',
  '.mlmodelc',
  '.mlpackage',
]
  .map((suffix) => `kMDItemFSName == "*${suffix}"c`)
  .join(' || ');

const enabled = `${volume}:\n\tIndexing enabled. \n`;

/**
 * Stand-ins for `df`, `mdutil` and `mdfind`, first on the PATH of the `env`
 * that `Spotlight` takes. `df -P <home>` prints the volume as its mount
 * point (`input.volume`, else the one above, on the file system
 * `input.filesystem`, else `/dev/disk3s5`); `mdutil -s <volume>` prints
 * `status`; `mdfind -onlyin <home> <query>` prints `paths`. Any other call
 * exits with 64; the program that `input.failing` names exits with 1.
 */
async function standIns(
  folder: string,
  input: {
    readonly home: string;
    readonly status: string;
    readonly paths: readonly string[];
    readonly volume?: string;
    readonly filesystem?: string;
    readonly failing?: 'df' | 'mdutil' | 'mdfind';
  },
): Promise<Record<string, string | undefined>> {
  const bin = join(folder, 'bin');
  await mkdir(bin);
  const mount = input.volume ?? volume;
  const dfLine = `${input.filesystem ?? '/dev/disk3s5'} 1942700360 1 1 1% ${mount}\n`;
  const scripts = {
    df: `const args = process.argv.slice(2);
if (args[0] === '-P' && args[1] === ${JSON.stringify(input.home)} && args.length === 2) {
  process.stdout.write(${JSON.stringify(`Filesystem 512-blocks Used Available Capacity Mounted on\n${dfLine}`)});
} else process.exitCode = 64;
`,
    mdutil: `const args = process.argv.slice(2);
if (args[0] === '-s' && args[1] === ${JSON.stringify(mount)} && args.length === 2) process.stdout.write(${JSON.stringify(input.status)});
else process.exitCode = 64;
`,
    mdfind: `const args = process.argv.slice(2);
if (args[0] === '-onlyin' && args[1] === ${JSON.stringify(input.home)} && args[2] === ${JSON.stringify(query)} && args.length === 3) {
  process.stdout.write(${JSON.stringify(input.paths.map((path) => `${path}\n`).join(''))});
} else process.exitCode = 64;
`,
  };
  for (const [name, script] of Object.entries(scripts)) {
    const path = join(bin, name);
    const body =
      name === input.failing
        ? `process.stderr.write('${name} failed\\n');\nprocess.exitCode = 1;\n`
        : script;
    await writeFile(path, `#!${process.execPath}\n${body}`);
    await chmod(path, 0o755);
  }
  return { PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}` };
}

void test.each(
  [
    {
      name: 'indexing disabled (mdutil -a -s on the Mac mini, #7694)',
      status: `${volume}:\n\tIndexing disabled.\n`,
      off: true,
    },
    {
      name: 'indexing and searching disabled',
      status: `${volume}:\n\tIndexing and searching disabled.\n`,
      off: true,
    },
    {
      name: 'indexing enabled',
      status: `${volume}:\n\tIndexing enabled. \n`,
      off: false,
    },
    {
      name: 'an unknown indexing state',
      status: `${volume}:\n\tError: unknown indexing state.\n`,
      off: false,
    },
  ],
  ({ name, status, off }) =>
    test(`Spotlight with ${name} gives a spotlight-off problem only when indexing is off`, async (t) => {
      // Arrange
      await using home = await new TemporaryFiles().directory('home-', {
        files: { 'Models/whisper.gguf': 'x' },
      });
      await using tools = await new TemporaryFiles().directory('tools-');
      const model = join(home.path, 'Models/whisper.gguf');
      const env = await standIns(tools.path, {
        home: home.path,
        status,
        paths: [model],
      });

      // Act
      const findings = await Array.fromAsync(
        new Spotlight({ home: home.path, clock: globalThis, env }).discover(
          t.signal,
        ),
      );

      // Assert
      assert.deepEqual(
        findings,
        off
          ? [{ kind: 'spotlight-off', discoverer: 'spotlight', volume }]
          : [
              {
                kind: 'stored',
                source: 'Spotlight',
                id: 'whisper',
                claim: 'loose',
                parts: [{ path: model, role: 'model' }],
              },
            ],
      );
    }),
);

test('Spotlight keeps the files that a folder read keeps and groups them as model folders and single files', async (t) => {
  // Arrange
  await using home = await new TemporaryFiles().directory('home-', {
    files: {
      'notes.txt': 'x',
      'Models/repo/config.json': '{}',
      'Models/repo/model.safetensors': 'x',
      'Models/repo/onnx/model.onnx': 'x',
      'Models/small.bin': 'x',
      'Models/Classifier.mlpackage/Data/model.mlmodel': 'x',
    },
  });
  await using tools = await new TemporaryFiles().directory('tools-');
  const at = (path: string) => join(home.path, path);
  const env = await standIns(tools.path, {
    home: home.path,
    status: enabled,
    paths: [
      at('Models/repo/model.safetensors'),
      at('Models/repo/onnx/model.onnx'),
      at('Models/small.bin'),
      at('Models/Classifier.mlpackage'),
      at('Models/Classifier.mlpackage/Data/model.mlmodel'),
      at('Models/gone.gguf'),
    ],
  });

  // Act
  const findings = await Array.fromAsync(
    new Spotlight({ home: home.path, clock: globalThis, env }).discover(
      t.signal,
    ),
  );

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'stored',
      source: 'Spotlight',
      id: 'repo',
      claim: 'loose',
      parts: [
        { path: at('Models/repo/model.safetensors'), role: 'model' },
        { path: at('Models/repo/onnx/model.onnx'), role: 'model' },
      ],
    },
    {
      kind: 'stored',
      source: 'Spotlight',
      id: 'Classifier',
      claim: 'loose',
      parts: [{ path: at('Models/Classifier.mlpackage'), role: 'model' }],
    },
  ] satisfies Finding[]);
});

void test.each(
  [{ failing: 'df' }, { failing: 'mdutil' }, { failing: 'mdfind' }] as const,
  ({ failing }) =>
    test(`Spotlight rejects with the ExitError of ${failing} when it exits with 1`, async (t) => {
      // Arrange
      await using home = await new TemporaryFiles().directory('home-');
      await using tools = await new TemporaryFiles().directory('tools-');
      const env = await standIns(tools.path, {
        home: home.path,
        status: enabled,
        paths: [],
        failing,
      });

      // Act
      const discovering = Array.fromAsync(
        new Spotlight({ home: home.path, clock: globalThis, env }).discover(
          t.signal,
        ),
      );

      // Assert
      await assert.rejects(discovering, (error: unknown) => {
        assert.ok(error instanceof ExitError);
        assert.equal(
          error.message,
          `${failing} ended (exit code 1): ${failing} failed\n`,
        );
        return true;
      });
    }),
);

void test.each(
  [
    {
      name: 'a mount point with a space',
      filesystem: '/dev/disk3s5',
      mount: '/Volumes/Model Disk',
    },
    {
      name: 'a file system with a space (autofs home)',
      filesystem: 'map auto_home',
      mount: '/System/Volumes/Data/home',
    },
  ],
  ({ name, filesystem, mount }) =>
    test(`Spotlight asks mdutil and names in spotlight-off the whole mount point of df -P, for ${name}`, async (t) => {
      // Arrange
      await using home = await new TemporaryFiles().directory('home-');
      await using tools = await new TemporaryFiles().directory('tools-');
      const env = await standIns(tools.path, {
        home: home.path,
        status: `${mount}:\n\tIndexing disabled.\n`,
        paths: [],
        volume: mount,
        filesystem,
      });

      // Act
      const findings = await Array.fromAsync(
        new Spotlight({ home: home.path, clock: globalThis, env }).discover(
          t.signal,
        ),
      );

      // Assert
      assert.deepEqual(findings, [
        { kind: 'spotlight-off', discoverer: 'spotlight', volume: mount },
      ] satisfies Finding[]);
    }),
);

test('Spotlight gives each path once, in sorted order, and no Core ML model that is a file', async (t) => {
  // Arrange
  await using home = await new TemporaryFiles().directory('home-', {
    files: {
      'c.gguf': 'x',
      'a.gguf': 'x',
      'b.gguf': 'x',
      'Fake.mlpackage': 'x',
    },
  });
  await using tools = await new TemporaryFiles().directory('tools-');
  const at = (path: string) => join(home.path, path);
  const env = await standIns(tools.path, {
    home: home.path,
    status: enabled,
    paths: [
      at('c.gguf'),
      at('a.gguf'),
      at('c.gguf'),
      at('Fake.mlpackage'),
      at('b.gguf'),
    ],
  });

  // Act
  const findings = await Array.fromAsync(
    new Spotlight({ home: home.path, clock: globalThis, env }).discover(
      t.signal,
    ),
  );

  // Assert
  assert.deepEqual(
    findings.map((finding) => finding.kind === 'stored' && finding.parts),
    ['a.gguf', 'b.gguf', 'c.gguf'].map((path) => [
      { path: at(path), role: 'model' },
    ]),
  );
});

test('Spotlight names a transformers.js model <org>/<repo> when its onnx/ folder is the only one that holds a candidate', async (t) => {
  // Arrange
  await using home = await new TemporaryFiles().directory('home-', {
    files: {
      'hub/Xenova/whisper-tiny/config.json': '{}',
      'hub/Xenova/whisper-tiny/onnx/model.onnx': 'x',
    },
  });
  await using tools = await new TemporaryFiles().directory('tools-');
  const model = join(home.path, 'hub/Xenova/whisper-tiny/onnx/model.onnx');
  const env = await standIns(tools.path, {
    home: home.path,
    status: enabled,
    paths: [model],
  });

  // Act
  const findings = await Array.fromAsync(
    new Spotlight({ home: home.path, clock: globalThis, env }).discover(
      t.signal,
    ),
  );

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'stored',
      source: 'Spotlight',
      id: 'Xenova/whisper-tiny',
      claim: 'loose',
      parts: [{ path: model, role: 'model' }],
    },
  ] satisfies Finding[]);
});

test('Spotlight gives a file-unreadable problem for a path whose stat refuses', async (t) => {
  // Arrange
  if (process.getuid?.() === 0) {
    t.skip('root reads through a folder of mode 444');
    return;
  }
  await using home = await new TemporaryFiles().directory('home-', {
    files: { 'nox/model.gguf': 'x' },
  });
  await using tools = await new TemporaryFiles().directory('tools-');
  const model = join(home.path, 'nox/model.gguf');
  const env = await standIns(tools.path, {
    home: home.path,
    status: enabled,
    paths: [model],
  });
  await chmod(join(home.path, 'nox'), 0o444);
  try {
    // Act
    const findings = await Array.fromAsync(
      new Spotlight({ home: home.path, clock: globalThis, env }).discover(
        t.signal,
      ),
    );

    // Assert
    assert.deepEqual(findings, [
      {
        kind: 'file-unreadable',
        discoverer: 'spotlight',
        path: model,
        code: 'EACCES',
      },
    ] satisfies Finding[]);
  } finally {
    await chmod(join(home.path, 'nox'), 0o755);
  }
});

test('Spotlight off macOS, with no mdutil on the PATH, rejects with a StartError that names mdutil', async (t) => {
  // Arrange
  await using home = await new TemporaryFiles().directory('home-');
  await using tools = await new TemporaryFiles().directory('tools-');
  const bin = join(tools.path, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'df'),
    `#!${process.execPath}\nprocess.stdout.write('Filesystem 512-blocks Used Available Capacity Mounted on\\n/dev/sda1 1 1 1 1% /\\n');\n`,
  );
  await chmod(join(bin, 'df'), 0o755);

  // Act
  const discovering = Array.fromAsync(
    new Spotlight({
      home: home.path,
      clock: globalThis,
      env: { PATH: bin },
    }).discover(t.signal),
  );

  // Assert
  await assert.rejects(discovering, (error: unknown) => {
    assert.ok(error instanceof StartError);
    assert.match(error.message, /mdutil/);
    return true;
  });
});
