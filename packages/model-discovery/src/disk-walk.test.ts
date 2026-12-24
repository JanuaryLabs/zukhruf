import assert from 'node:assert/strict';
import { chmod, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { type Clock, poll } from '@zukhruf/async';
import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';

import {
  type Discoverer,
  DiskWalk,
  type Finding,
  ModelInventory,
  defaultRoots,
} from './index.ts';

function walk(roots: readonly string[]): DiskWalk {
  return new DiskWalk({ roots, clock: globalThis, env: process.env });
}

/** The first bytes of a legacy llama.cpp file: the magic `ggml` as a little-endian u32. */
const ggml = 'lmgg0000';

/** The pid of a running walker whose arguments hold `marker`, from `ps`, or undefined when none runs yet. */
async function walkerPid(marker: string): Promise<number | undefined> {
  const run = await new Command('ps', ['-eo', 'pid=,args='], {
    env: process.env,
    clock: globalThis,
  }).run();
  const line = run.stdout
    .split('\n')
    .find((each) => each.includes('walker') && each.includes(marker));
  return line === undefined ? undefined : Number(line.trim().split(/\s+/)[0]);
}

test('a walk gives a loose model of each model folder and single file, and reads hidden folders but not .git', async (t) => {
  // Arrange
  await using root = await new TemporaryFiles().directory('walk-', {
    files: {
      'notes.txt': 'x',
      'repo/config.json': '{}',
      'repo/model-00001-of-00002.safetensors': 'x',
      'repo/model-00002-of-00002.safetensors': 'x',
      'loose/whisper.ggml': ggml,
      'loose/small.bin': 'x',
      '.cache/hidden.gguf': 'x',
      '.git/objects/packed.gguf': 'x',
    },
  });

  // Act
  const findings = await Array.fromAsync(walk([root.path]).discover(t.signal));

  // Assert
  const at = (path: string) => ({
    path: join(root.path, path),
    role: 'model' as const,
  });
  assert.deepEqual(findings, [
    {
      kind: 'stored',
      source: 'disk walk',
      id: 'repo',
      claim: 'loose',
      parts: [
        at('repo/model-00001-of-00002.safetensors'),
        at('repo/model-00002-of-00002.safetensors'),
      ],
    },
    {
      kind: 'stored',
      source: 'disk walk',
      id: 'hidden',
      claim: 'loose',
      parts: [at('.cache/hidden.gguf')],
    },
    {
      kind: 'stored',
      source: 'disk walk',
      id: 'whisper',
      claim: 'loose',
      parts: [at('loose/whisper.ggml')],
    },
  ] satisfies Finding[]);
});

test('a folder that refuses its read is one folder-unreadable problem for the topmost refused folder, and the models beside it are still found', async (t) => {
  // Arrange
  if (process.getuid?.() === 0) {
    t.skip('root reads a folder of mode 000');
    return;
  }
  await using root = await new TemporaryFiles().directory('walk-', {
    files: {
      'model.gguf': 'x',
      'locked/inner/deeper/hidden.gguf': 'x',
    },
  });
  const locked = join(root.path, 'locked');
  await chmod(locked, 0o000);
  try {
    // Act
    const findings = await Array.fromAsync(
      walk([root.path]).discover(t.signal),
    );

    // Assert
    assert.deepEqual(findings, [
      {
        kind: 'folder-unreadable',
        discoverer: 'disk-walk',
        path: locked,
        code: 'EACCES',
      },
      {
        kind: 'stored',
        source: 'disk walk',
        id: 'model',
        claim: 'loose',
        parts: [{ path: join(root.path, 'model.gguf'), role: 'model' }],
      },
    ] satisfies Finding[]);
  } finally {
    await chmod(locked, 0o755);
  }
});

test('a folder that lists its files but does not let the walk through gives a file-unreadable problem for each file that may be a model and a folder-unreadable one for its subfolder', async (t) => {
  // Arrange
  if (process.getuid?.() === 0) {
    t.skip('root reads through a folder of mode 444');
    return;
  }
  await using root = await new TemporaryFiles().directory('walk-', {
    files: {
      'a.gguf': 'x',
      'nox/model.gguf': 'x',
      'nox/sub/deep.gguf': 'x',
    },
  });
  const nox = join(root.path, 'nox');
  await chmod(nox, 0o444);
  try {
    // Act
    const findings = await Array.fromAsync(
      walk([root.path]).discover(t.signal),
    );

    // Assert
    assert.deepEqual(findings, [
      {
        kind: 'file-unreadable',
        discoverer: 'disk-walk',
        path: join(nox, 'model.gguf'),
        code: 'EACCES',
      },
      {
        kind: 'folder-unreadable',
        discoverer: 'disk-walk',
        path: join(nox, 'sub'),
        code: 'EACCES',
      },
      {
        kind: 'stored',
        source: 'disk walk',
        id: 'a',
        claim: 'loose',
        parts: [{ path: join(root.path, 'a.gguf'), role: 'model' }],
      },
    ] satisfies Finding[]);
  } finally {
    await chmod(nox, 0o755);
  }
});

test('a root that refuses its read is a folder-unreadable problem', async (t) => {
  // Arrange
  if (process.getuid?.() === 0) {
    t.skip('root reads a folder of mode 000');
    return;
  }
  await using root = await new TemporaryFiles().directory('walk-', {
    files: { 'model.gguf': 'x' },
  });
  await chmod(root.path, 0o000);
  try {
    // Act
    const findings = await Array.fromAsync(
      walk([root.path]).discover(t.signal),
    );

    // Assert
    assert.deepEqual(findings, [
      {
        kind: 'folder-unreadable',
        discoverer: 'disk-walk',
        path: root.path,
        code: 'EACCES',
      },
    ] satisfies Finding[]);
  } finally {
    await chmod(root.path, 0o755);
  }
});

void test.each(
  [
    {
      name: 'a folder with config.json is one model of its files and those of its direct subfolders',
      files: {
        'cfg/config.json': '{}',
        'cfg/model.safetensors': 'x',
        'cfg/onnx/model.onnx': 'x',
        'other.txt': 'x',
      },
      id: 'cfg',
      parts: ['cfg/model.safetensors', 'cfg/onnx/model.onnx'],
    },
    {
      name: 'a shard set with no config.json is one model named after its folder',
      files: {
        'shards/model-00001-of-00002.gguf': 'x',
        'shards/model-00002-of-00002.gguf': 'x',
      },
      id: 'shards',
      parts: [
        'shards/model-00001-of-00002.gguf',
        'shards/model-00002-of-00002.gguf',
      ],
    },
    {
      name: 'a transformers.js <org>/<repo>/onnx/ under a folder that holds only folders is one model <org>/<repo>',
      files: {
        'Xenova/whisper-tiny/config.json': '{}',
        'Xenova/whisper-tiny/onnx/model.onnx': 'x',
      },
      id: 'Xenova/whisper-tiny',
      parts: ['Xenova/whisper-tiny/onnx/model.onnx'],
    },
    {
      name: 'a .litertlm file with no config.json beside it as one model named after the file',
      files: { 'models/gemma.litertlm': 'x' },
      id: 'gemma',
      parts: ['models/gemma.litertlm'],
    },
  ],
  ({ name, files, id, parts }) =>
    test(`a walk groups ${name}`, async (t) => {
      // Arrange
      await using root = await new TemporaryFiles().directory('walk-', {
        files,
      });

      // Act
      const findings = await Array.fromAsync(
        walk([root.path]).discover(t.signal),
      );

      // Assert
      assert.deepEqual(findings, [
        {
          kind: 'stored',
          source: 'disk walk',
          id,
          claim: 'loose',
          parts: parts.map((path) => ({
            path: join(root.path, path),
            role: 'model',
          })),
        },
      ]);
    }),
);

test('a walk gives its single files in sorted order, whatever order the folder lists them in', async (t) => {
  // Arrange
  await using root = await new TemporaryFiles().directory('walk-', {
    files: { 'c.gguf': 'x', 'a.gguf': 'x', 'b.gguf': 'x', 'd.gguf': 'x' },
  });

  // Act
  const findings = await Array.fromAsync(walk([root.path]).discover(t.signal));

  // Assert
  assert.deepEqual(
    findings.map((finding) => finding.kind === 'stored' && finding.id),
    ['a', 'b', 'c', 'd'],
  );
});

test('a root that is not there gives no finding', async (t) => {
  // Arrange
  await using root = await new TemporaryFiles().directory('walk-');

  // Act
  const findings = await Array.fromAsync(
    walk([join(root.path, 'gone')]).discover(t.signal),
  );

  // Assert
  assert.deepEqual(findings, []);
});

test('an abort rejects the walk with its reason and kills the walker', async (t) => {
  // Arrange
  await using marker = await new TemporaryFiles().directory('walk-marker-');
  // The workspace's packages, a thousand times over: about 0.5 s a time on
  // the devbox, so a walk that the abort does not end outlives the test.
  const large = join(import.meta.dirname, '../../../node_modules');
  const controller = new AbortController();
  const reason = new Error('the caller stopped');
  const settled = Array.fromAsync(
    walk([marker.path, ...Array.from({ length: 1000 }, () => large)]).discover(
      controller.signal,
    ),
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    const pid = await poll(() => walkerPid(marker.path), {
      interval: 20,
      signal: t.signal,
      clock: globalThis,
    });

    // Act
    controller.abort(reason);

    // Assert
    assert.equal(await settled, reason);
    assert.throws(
      () => process.kill(pid, 0),
      (error: unknown) => isErrno(error, 'ESRCH'),
    );
  } finally {
    controller.abort(reason);
    await settled;
  }
});

test('an abort while the walker starts rejects the walk with its reason and leaves no walker', async () => {
  // Arrange
  await using marker = await new TemporaryFiles().directory('walk-marker-');
  const large = join(import.meta.dirname, '../../../node_modules');
  const controller = new AbortController();
  const reason = new Error('the caller stopped');
  const walking = walk([
    marker.path,
    ...Array.from({ length: 1000 }, () => large),
  ]).discover(controller.signal);
  const first = walking.next().then(
    () => undefined,
    (error: unknown) => error,
  );

  // Act
  controller.abort(reason);

  // Assert
  assert.equal(await first, reason);
  assert.equal(await walkerPid(marker.path), undefined);
});

test('a walker that exits with an error rejects the walk with its ExitError', async (t) => {
  // Arrange
  await using root = await new TemporaryFiles().directory('walk-', {
    files: { 'model.gguf': 'x' },
  });
  const broken = new DiskWalk({
    roots: [root.path],
    clock: globalThis,
    env: { ...process.env, NODE_OPTIONS: '--require=/no/such/module.cjs' },
  });

  // Act
  const discovering = Array.fromAsync(broken.discover(t.signal));

  // Assert
  await assert.rejects(discovering, (error: unknown) => {
    assert.ok(error instanceof ExitError);
    assert.deepEqual(error.end, { exitCode: 1 });
    return true;
  });
});

test('when every open folder has made no progress for 15 s on the clock, the walk ends with a folder-blocked problem for each', async (t) => {
  // Arrange
  await using marker = await new TemporaryFiles().directory('walk-marker-');
  const large = join(import.meta.dirname, '../../../node_modules');
  // Time jumps 15 s each time a timer of the clock fires, while the walker,
  // a thousand times through the workspace's packages, has folders open.
  let jump = 0;
  const clock: Clock = {
    setTimeout: (callback, ms) =>
      globalThis.setTimeout(() => {
        jump += 15_000;
        callback();
      }, ms),
    clearTimeout: globalThis.clearTimeout,
    performance: { now: () => globalThis.performance.now() + jump },
  };
  const blocked = new DiskWalk({
    roots: [marker.path, ...Array.from({ length: 1000 }, () => large)],
    clock,
    env: process.env,
  });

  // Act
  const findings = await Array.fromAsync(blocked.discover(t.signal));

  // Assert
  const problems = findings.filter((finding) => finding.kind !== 'stored');
  assert.ok(problems.length > 0, 'no folder-blocked problem');
  for (const problem of problems) {
    assert.equal(problem.kind, 'folder-blocked');
    assert.equal(problem.discoverer, 'disk-walk');
  }
  assert.ok(
    problems.some(
      (problem) => problem.kind === 'folder-blocked' && problem.seconds >= 15,
    ),
  );
  assert.equal(await walkerPid(marker.path), undefined);
});

test('a file that an owner names and the walk finds is one model with the owner name only', async (t) => {
  // Arrange
  await using root = await new TemporaryFiles().directory('walk-', {
    files: { 'app/whisper.ggml': ggml },
  });
  const path = join(root.path, 'app/whisper.ggml');
  const owner: Discoverer = {
    name: 'app-folders',
    async *discover() {
      yield {
        kind: 'stored',
        source: 'Hex',
        id: 'whisper-base',
        claim: 'owner',
        parts: [{ path, role: 'model' }],
      };
    },
  };

  // Act
  const inventory = await new ModelInventory([walk([root.path]), owner]).list(
    t.signal,
  );

  // Assert
  assert.deepEqual(
    inventory.models.map((model) => model.names),
    [[{ source: 'Hex', id: 'whisper-base', claim: 'owner' }]],
  );
});

test('the default roots of Linux are the top-level folders of / that the operating system does not own, and /usr/local', async () => {
  // Arrange
  const system = ['proc', 'sys', 'dev', 'etc', 'usr', 'bin', 'boot', 'run'];
  const topLevel = await readdir('/');

  // Act
  const roots = await defaultRoots('linux');

  // Assert
  assert.equal(roots.at(-1), '/usr/local');
  for (const name of system)
    assert.ok(!roots.includes(`/${name}`), `/${name} is a root`);
  for (const root of roots.slice(0, -1))
    assert.ok(topLevel.includes(root.slice(1)), `${root} is not in /`);
});

test('the default roots of macOS are the folders people and their programs use', async () => {
  // Act
  const roots = await defaultRoots('darwin');

  // Assert
  assert.deepEqual(roots, [
    '/Applications',
    '/Library',
    '/Users',
    '/opt',
    '/usr/local',
  ]);
});
