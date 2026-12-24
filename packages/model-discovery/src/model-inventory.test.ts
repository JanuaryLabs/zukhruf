import assert from 'node:assert/strict';
import { pbkdf2 } from 'node:crypto';
import { once } from 'node:events';
import { chmod, link, mkdir, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  type Discoverer,
  type Finding,
  type Format,
  ModelInventory,
  type Served,
  type Stored,
} from './index.ts';

const derive = promisify(pbkdf2);

/** A discoverer that yields `findings` in order, as a source would. */
function discoverer(name: string, findings: readonly Finding[]): Discoverer {
  return {
    name,
    async *discover(signal) {
      for (const finding of findings) {
        signal.throwIfAborted();
        yield finding;
      }
    },
  };
}

function stored(
  source: string,
  id: string,
  claim: Stored['claim'],
  ...paths: [string, ...string[]]
): Stored {
  const [first, ...rest] = paths;
  return {
    kind: 'stored',
    source,
    id,
    claim,
    parts: [
      { path: first, role: 'model' },
      ...rest.map((path) => ({ path, role: 'model' as const })),
    ],
  };
}

/** A GGUF v3 header with string and u32 metadata, as llama.cpp writes it. */
function gguf(metadata: Record<string, string | number>): Uint8Array {
  const text = (value: string) => {
    const bytes = Buffer.from(value);
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(bytes.length));
    return Buffer.concat([length, bytes]);
  };
  const entries = Object.entries(metadata).map(([key, value]) => {
    const type = Buffer.alloc(4);
    if (typeof value === 'string') {
      type.writeUInt32LE(8);
      return Buffer.concat([text(key), type, text(value)]);
    }
    type.writeUInt32LE(4);
    const number = Buffer.alloc(4);
    number.writeUInt32LE(value);
    return Buffer.concat([text(key), type, number]);
  });
  return Buffer.concat([ggufHead(0n, BigInt(entries.length)), ...entries]);
}

/** The 24 bytes before the metadata of a GGUF v3 file. */
function ggufHead(tensorCount: bigint, metadataCount: bigint): Buffer {
  const head = Buffer.alloc(24);
  head.write('GGUF', 0, 'latin1');
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(tensorCount, 8);
  head.writeBigUInt64LE(metadataCount, 16);
  return head;
}

const llama = gguf({
  'general.architecture': 'llama',
  'general.file_type': 15,
});

test('an aborted signal rejects the list with its reason', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': llama },
  });
  const reason = new Error('the caller gave up');
  const controller = new AbortController();
  controller.abort(reason);
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'model', 'loose', join(folder.path, 'model.gguf')),
    ]),
  ]);

  // Act
  const listing = inventory.list(controller.signal);

  // Assert
  await assert.rejects(listing, (error) => error === reason);
});

test('an abort while a discoverer waits rejects the list with its reason', async () => {
  // Arrange
  const reason = new Error('the caller gave up');
  const controller = new AbortController();
  const waiting: Discoverer = {
    name: 'ollama',
    async *discover(signal) {
      const aborted = once(signal, 'abort');
      controller.abort(reason);
      await aborted;
      signal.throwIfAborted();
      yield* [];
    },
  };

  // Act
  const listing = new ModelInventory([waiting]).list(controller.signal);

  // Assert
  await assert.rejects(listing, (error) => error === reason);
});

test('an error that a discoverer throws rejects the list with it', async () => {
  // Arrange
  const failure = new Error('EIO');
  const failing: Discoverer = {
    name: 'disk-walk',
    // It fails before its first finding.
    async *discover() {
      await Promise.reject(failure);
      yield* [];
    },
  };

  // Act
  const listing = new ModelInventory([failing]).list(
    new AbortController().signal,
  );

  // Assert
  await assert.rejects(listing, (error) => error === failure);
});

test('the problems of each discoverer keep the order of the discoverers', async () => {
  // Arrange
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      {
        kind: 'folder-unreadable',
        discoverer: 'disk-walk',
        path: '/private',
        code: 'EACCES',
      },
    ]),
    discoverer('ollama', [
      {
        kind: 'server-unreachable',
        discoverer: 'ollama',
        origin: 'http://127.0.0.1:11434',
        code: 'ECONNREFUSED',
      },
    ]),
  ]);

  // Act
  const { problems } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    problems.map((problem) => problem.kind),
    ['folder-unreadable', 'server-unreachable'],
  );
});

test('a loose file that an owner names through a symbolic link is one model with the owner name only', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'blobs/sha256-1': llama },
  });
  const blob = join(folder.path, 'blobs/sha256-1');
  const snapshot = join(folder.path, 'snapshots/main/model-Q4_K_M.gguf');
  await mkdir(join(folder.path, 'snapshots/main'), { recursive: true });
  await symlink(blob, snapshot);
  const inventory = new ModelInventory([
    discoverer('disk-walk', [stored('disk walk', 'sha256-1', 'loose', blob)]),
    discoverer('hugging-face-cache', [
      stored('Hugging Face', 'org/model:Q4_K_M', 'owner', snapshot),
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.equal(models.length, 1);
  assert.deepEqual(models[0]?.names, [
    { source: 'Hugging Face', id: 'org/model:Q4_K_M', claim: 'owner' },
  ]);
  assert.equal(models[0].files[0].path, snapshot);
  assert.equal(models[0].files[0].realPath, blob);
});

test('a loose file that an owner names through a hard link is one model with the owner name only', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'walk/model.gguf': llama },
  });
  const walked = join(folder.path, 'walk/model.gguf');
  const owned = join(folder.path, 'app/model.gguf');
  await mkdir(join(folder.path, 'app'));
  await link(walked, owned);
  const inventory = new ModelInventory([
    discoverer('disk-walk', [stored('disk walk', 'model', 'loose', walked)]),
    discoverer('app-folders', [stored('Hex', 'model', 'owner', owned)]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => model.names),
    [[{ source: 'Hex', id: 'model', claim: 'owner' }]],
  );
});

test('loose hard links of one file are one model with each source and id once', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'first/model.gguf': llama },
  });
  const first = join(folder.path, 'first/model.gguf');
  const second = join(folder.path, 'second/model.gguf');
  const renamed = join(folder.path, 'second/renamed.gguf');
  await mkdir(join(folder.path, 'second'));
  await link(first, second);
  await link(first, renamed);
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'model', 'loose', first),
      stored('disk walk', 'model', 'loose', second),
      stored('disk walk', 'renamed', 'loose', renamed),
    ]),
    discoverer('spotlight', [stored('Spotlight', 'model', 'loose', first)]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => model.names),
    [
      [
        { source: 'Spotlight', id: 'model', claim: 'loose' },
        { source: 'disk walk', id: 'model', claim: 'loose' },
        { source: 'disk walk', id: 'renamed', claim: 'loose' },
      ],
    ],
  );
});

test('a loose file beside an owner file stays a loose model', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'owned.gguf': llama, 'other.gguf': llama },
  });
  const owned = join(folder.path, 'owned.gguf');
  const other = join(folder.path, 'other.gguf');
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'owned', 'loose', owned),
      stored('disk walk', 'other', 'loose', other),
    ]),
    discoverer('app-folders', [stored('Hex', 'owned', 'owner', owned)]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => model.names),
    [
      [{ source: 'disk walk', id: 'other', claim: 'loose' }],
      [{ source: 'Hex', id: 'owned', claim: 'owner' }],
    ],
  );
});

test('two owners of one file give one model with both names', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'blobs/sha256-1': llama },
  });
  const blob = join(folder.path, 'blobs/sha256-1');
  const snapshot = join(folder.path, 'model.gguf');
  await symlink(blob, snapshot);
  const inventory = new ModelInventory([
    discoverer('ollama', [stored('Ollama', 'llama:latest', 'owner', blob)]),
    discoverer('hugging-face-cache', [
      stored('Hugging Face', 'org/llama:Q4_K_M', 'owner', snapshot),
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => model.names),
    [
      [
        { source: 'Hugging Face', id: 'org/llama:Q4_K_M', claim: 'owner' },
        { source: 'Ollama', id: 'llama:latest', claim: 'owner' },
      ],
    ],
  );
});

function served(runs: Served['runs']): Served {
  return {
    kind: 'served',
    source: 'llama.cpp',
    origin: 'http://127.0.0.1:8080',
    name: 'llama',
    status: 'loaded',
    runs,
  };
}

test('a served model that runs a file by another path is served by the model of that file', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': llama },
  });
  const file = join(folder.path, 'model.gguf');
  const argument = join(folder.path, 'given.gguf');
  await symlink(file, argument);
  const running = served({ kind: 'file', path: argument });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [stored('disk walk', 'model', 'loose', file)]),
    discoverer('llama-cpp-router', [running]),
  ]);

  // Act
  const { models, unattached, problems } = await inventory.list(
    new AbortController().signal,
  );

  // Assert
  assert.deepEqual(
    models.map((model) => model.servedBy),
    [[running]],
  );
  assert.deepEqual(unattached, []);
  assert.deepEqual(problems, []);
});

test('a served model that runs a folder, by a link to it, is served by the model one of whose files lies in it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-');
  await mkdir(join(folder.path, 'other'));
  await mkdir(join(folder.path, 'qwen'));
  await writeFile(join(folder.path, 'other', 'model.gguf'), llama);
  await writeFile(join(folder.path, 'qwen', 'model.gguf'), llama);
  await symlink(join(folder.path, 'qwen'), join(folder.path, 'linked'));
  const running = served({ kind: 'folder', path: join(folder.path, 'linked') });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored(
        'disk walk',
        'other',
        'loose',
        join(folder.path, 'other', 'model.gguf'),
      ),
      stored(
        'disk walk',
        'qwen',
        'loose',
        join(folder.path, 'qwen', 'model.gguf'),
      ),
    ]),
    discoverer('omlx', [running]),
  ]);

  // Act
  const { models, unattached, problems } = await inventory.list(
    new AbortController().signal,
  );

  // Assert
  assert.deepEqual(
    models.map((model) => [model.names[0].id, model.servedBy]),
    [
      ['other', []],
      ['qwen', [running]],
    ],
  );
  assert.deepEqual(unattached, []);
  assert.deepEqual(problems, []);
});

void test.each(
  [
    {
      name: 'a folder whose name the model folder only starts with',
      folder: 'qw',
    },
    { name: 'a folder that is not there', folder: 'gone' },
    { name: 'the model file itself', folder: 'qwen/model.gguf' },
    {
      name: 'a folder below the folder of the model file',
      folder: 'qwen/sub',
    },
  ],
  ({ name, folder: runsIn }) =>
    test(`a served model that runs ${name} is unresolved`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('models-');
      await mkdir(join(folder.path, 'qw'));
      await mkdir(join(folder.path, 'qwen/sub'), { recursive: true });
      await writeFile(join(folder.path, 'qwen', 'model.gguf'), llama);
      const running = served({
        kind: 'folder',
        path: join(folder.path, runsIn),
      });
      const inventory = new ModelInventory([
        discoverer('disk-walk', [
          stored(
            'disk walk',
            'qwen',
            'loose',
            join(folder.path, 'qwen', 'model.gguf'),
          ),
        ]),
        discoverer('omlx', [running]),
      ]);

      // Act
      const { models, problems } = await inventory.list(
        new AbortController().signal,
      );

      // Assert
      assert.deepEqual(
        models.map((model) => model.servedBy),
        [[]],
      );
      assert.deepEqual(problems, [
        { kind: 'runs-unresolved', served: running },
      ]);
    }),
);

test('a served model that runs a folder that holds two models is served by the first in sorted order', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'shared/a.gguf': llama, 'shared/b.gguf': llama },
  });
  const running = served({ kind: 'folder', path: join(folder.path, 'shared') });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'b', 'loose', join(folder.path, 'shared/b.gguf')),
      stored('disk walk', 'a', 'loose', join(folder.path, 'shared/a.gguf')),
    ]),
    discoverer('omlx', [running]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => [model.names[0].id, model.servedBy]),
    [
      ['a', [running]],
      ['b', []],
    ],
  );
});

test('a served model that runs a folder is served by a model whose file is a link into it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'store/blob.gguf': llama },
  });
  await mkdir(join(folder.path, 'named'));
  await symlink(
    join(folder.path, 'store/blob.gguf'),
    join(folder.path, 'named/model.gguf'),
  );
  const running = served({ kind: 'folder', path: join(folder.path, 'store') });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored(
        'disk walk',
        'model',
        'loose',
        join(folder.path, 'named/model.gguf'),
      ),
    ]),
    discoverer('omlx', [running]),
  ]);

  // Act
  const { models, problems } = await inventory.list(
    new AbortController().signal,
  );

  // Assert
  assert.deepEqual(
    models.map((model) => model.servedBy),
    [[running]],
  );
  assert.deepEqual(problems, []);
});

test('a served model that runs a stored name of its own discoverer is served by that model', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'sha256-1': llama },
  });
  const running = served({
    kind: 'stored',
    source: 'Ollama',
    id: 'llama:latest',
  });
  const inventory = new ModelInventory([
    discoverer('ollama', [
      stored('Ollama', 'llama:latest', 'owner', join(folder.path, 'sha256-1')),
      running,
    ]),
  ]);

  // Act
  const { models, problems } = await inventory.list(
    new AbortController().signal,
  );

  // Assert
  assert.deepEqual(
    models.map((model) => model.servedBy),
    [[running]],
  );
  assert.deepEqual(problems, []);
});

test('a served model that runs a stored name of another discoverer instance is unresolved', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'sha256-1': llama },
  });
  const running = served({
    kind: 'stored',
    source: 'Ollama',
    id: 'llama:latest',
  });
  const inventory = new ModelInventory([
    discoverer('ollama', [
      stored('Ollama', 'llama:latest', 'owner', join(folder.path, 'sha256-1')),
    ]),
    discoverer('ollama', [running]),
  ]);

  // Act
  const { models, problems } = await inventory.list(
    new AbortController().signal,
  );

  // Assert
  assert.deepEqual(
    models.map((model) => model.servedBy),
    [[]],
  );
  assert.deepEqual(problems, [{ kind: 'runs-unresolved', served: running }]);
});

test('a served model whose file no model has is unresolved', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-');
  const running = served({
    kind: 'file',
    path: join(folder.path, 'gone.gguf'),
  });
  const inventory = new ModelInventory([
    discoverer('llama-cpp-router', [running]),
  ]);

  // Act
  const { unattached, problems } = await inventory.list(
    new AbortController().signal,
  );

  // Assert
  assert.deepEqual(unattached, []);
  assert.deepEqual(problems, [{ kind: 'runs-unresolved', served: running }]);
});

test('a served model whose runs is unknown is unattached and nowhere else', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': llama },
  });
  const running = served({ kind: 'unknown' });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'model', 'loose', join(folder.path, 'model.gguf')),
    ]),
    discoverer('omlx', [running]),
  ]);

  // Act
  const { models, unattached, problems } = await inventory.list(
    new AbortController().signal,
  );

  // Assert
  assert.deepEqual(unattached, [running]);
  assert.deepEqual(
    models.map((model) => model.servedBy),
    [[]],
  );
  assert.deepEqual(problems, []);
});

test('a file that refuses a read is a file-unreadable problem with its errno, and no model', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': llama },
  });
  const file = join(folder.path, 'model.gguf');
  await chmod(file, 0o000);
  const inventory = new ModelInventory([
    discoverer('disk-walk', [stored('disk walk', 'model', 'loose', file)]),
  ]);

  // Act
  const { models, problems } = await inventory.list(
    new AbortController().signal,
  );

  // Assert
  assert.deepEqual(models, []);
  assert.deepEqual(problems, [
    { kind: 'file-unreadable', path: file, code: 'EACCES' },
  ]);
});

test('a part that went away before the stat leaves its model with no problem', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-');
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'model', 'loose', join(folder.path, 'gone.gguf')),
    ]),
  ]);

  // Act
  const inventoryOf = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(inventoryOf, { models: [], unattached: [], problems: [] });
});

test('a gguf file gives its architecture and quantization from its header', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'sha256-1': llama },
  });
  const inventory = new ModelInventory([
    discoverer('ollama', [
      stored('Ollama', 'llama', 'owner', join(folder.path, 'sha256-1')),
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(models[0]?.files[0], {
    path: join(folder.path, 'sha256-1'),
    realPath: join(folder.path, 'sha256-1'),
    role: 'model',
    format: 'gguf',
    architecture: 'llama',
    quantization: 'Q4_K_M',
    bytes: llama.byteLength,
  });
});

test('a gguf file with no file type has no quantization', async () => {
  // Arrange
  const whisper = gguf({ 'general.architecture': 'whisper' });
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': whisper },
  });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'model', 'loose', join(folder.path, 'model.gguf')),
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(models[0]?.files[0], {
    path: join(folder.path, 'model.gguf'),
    realPath: join(folder.path, 'model.gguf'),
    role: 'model',
    format: 'gguf',
    architecture: 'whisper',
    bytes: whisper.byteLength,
  });
});

test('a gguf file whose general.name is not a string has no name', async () => {
  // Arrange
  const numbered = gguf({
    'general.architecture': 'llama',
    'general.name': 7,
  });
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': numbered },
  });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'model', 'loose', join(folder.path, 'model.gguf')),
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(models[0]?.files[0], {
    path: join(folder.path, 'model.gguf'),
    realPath: join(folder.path, 'model.gguf'),
    role: 'model',
    format: 'gguf',
    architecture: 'llama',
    bytes: numbered.byteLength,
  });
});

test('a gguf file gives its general.name as its name', async () => {
  // Arrange
  const parakeet = gguf({
    'general.architecture': 'parakeet',
    'general.name': 'Parakeet Arabic',
  });
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': parakeet },
  });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'model', 'loose', join(folder.path, 'model.gguf')),
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(models[0]?.files[0], {
    path: join(folder.path, 'model.gguf'),
    realPath: join(folder.path, 'model.gguf'),
    role: 'model',
    format: 'gguf',
    architecture: 'parakeet',
    name: 'Parakeet Arabic',
    bytes: parakeet.byteLength,
  });
});

void test.each(
  [
    {
      bytes: Buffer.from('GGUF\u0003\u0000\u0000\u0000', 'latin1'),
      message: 'general.architecture is missing from the header',
    },
    {
      bytes: Buffer.concat([Buffer.from('GGUF', 'latin1'), Buffer.alloc(20)]),
      message: 'not a valid gguf file: unsupported version "0"',
    },
    {
      bytes: ggufHead(2n ** 40n, 0n),
      message: 'Tensor count 1099511627776 exceeds maximum allowed (10000000)',
    },
    {
      // One metadata entry: the key `a`, then the value type 99.
      bytes: Buffer.from([
        ...ggufHead(0n, 1n),
        ...[1, 0, 0, 0, 0, 0, 0, 0],
        ...Buffer.from('a'),
        ...[99, 0, 0, 0],
      ]),
      message: 'Unsupported metadata type: 99',
    },
  ],
  ({ bytes, message }) =>
    test(`a gguf header that does not parse is gguf-unparsed: ${message}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('models-', {
        files: { 'model.gguf': bytes },
      });
      const file = join(folder.path, 'model.gguf');
      const inventory = new ModelInventory([
        discoverer('disk-walk', [stored('disk walk', 'model', 'loose', file)]),
      ]);

      // Act
      const { models, problems } = await inventory.list(
        new AbortController().signal,
      );

      // Assert
      assert.deepEqual(models, []);
      assert.deepEqual(problems, [
        { kind: 'gguf-unparsed', path: file, message },
      ]);
    }),
);

const safetensorsHeader = '{"__metadata__":{}}';
const safetensorsLength = Buffer.alloc(8);
safetensorsLength.writeBigUInt64LE(BigInt(safetensorsHeader.length));

void test.each(
  [
    {
      name: 'sha256-ggml',
      bytes: Buffer.from('lmgg0000', 'latin1'),
      format: 'ggml',
    },
    {
      name: 'sha256-ggmf',
      bytes: Buffer.from('fmgg0000', 'latin1'),
      format: 'ggml',
    },
    {
      name: 'sha256-ggjt',
      bytes: Buffer.from('tjgg0000', 'latin1'),
      format: 'ggml',
    },
    {
      name: 'model.safetensors',
      bytes: Buffer.concat([safetensorsLength, Buffer.from(safetensorsHeader)]),
      format: 'safetensors',
    },
    {
      name: 'model.onnx',
      bytes: Buffer.from([0x08, 0x07, 0x12]),
      format: 'onnx',
    },
    {
      name: 'model.ort',
      bytes: Buffer.from('\u0010\u0000\u0000\u0000ORTM', 'latin1'),
      format: 'onnx',
    },
    {
      name: 'model.onnx_data',
      bytes: Buffer.from([1, 2, 3]),
      format: 'onnx',
    },
    {
      name: 'model.onnx.data',
      bytes: Buffer.from([1, 2, 3]),
      format: 'onnx',
    },
    {
      name: 'pytorch_model.bin',
      bytes: Buffer.from('PK\u0003\u0004', 'latin1'),
      format: 'pytorch',
    },
    {
      name: 'model.pt',
      bytes: Buffer.from([0x80, 0x02, 0x7d]),
      format: 'pytorch',
    },
    {
      name: 'model.pth',
      bytes: Buffer.from([0x80, 0x03, 0x7d]),
      format: 'pytorch',
    },
    {
      name: 'model.ckpt',
      bytes: Buffer.from([0x80, 0x04, 0x7d]),
      format: 'pytorch',
    },
    {
      name: 'weights.pt',
      bytes: Buffer.from([0x80, 0x05, 0x7d]),
      format: 'pytorch',
    },
    {
      name: 'model.tflite',
      bytes: Buffer.from('\u001c\u0000\u0000\u0000TFL3', 'latin1'),
      format: 'tflite',
    },
    {
      name: 'model.litertlm',
      bytes: Buffer.from(
        'LITERTLM\u0001\u0000\u0000\u0000\u0009\u0000\u0000\u0000',
        'latin1',
      ),
      format: 'litertlm',
    },
    {
      name: 'model.h5',
      bytes: Buffer.from('\u0089HDF\r\n\u001a\n', 'latin1'),
      format: 'keras',
    },
    {
      name: 'model.keras',
      bytes: Buffer.from('PK\u0003\u0004', 'latin1'),
      format: 'keras',
    },
    {
      name: 'model.mlmodel',
      bytes: Buffer.from([0x08, 0x04]),
      format: 'coreml',
    },
  ] satisfies { name: string; bytes: Uint8Array; format: Format }[],
  ({ name, bytes, format }) =>
    test(`${name} is read as ${format}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('models-', {
        files: { [name]: bytes },
      });
      const inventory = new ModelInventory([
        discoverer('disk-walk', [
          stored('disk walk', name, 'loose', join(folder.path, name)),
        ]),
      ]);

      // Act
      const { models } = await inventory.list(new AbortController().signal);

      // Assert
      assert.deepEqual(
        models.map((model) =>
          model.files.map((file) => [file.format, file.bytes]),
        ),
        [[[format, bytes.byteLength]]],
      );
    }),
);

test('a Core ML folder is one coreml file with the bytes of everything in it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: {
      'Encoder.mlmodelc/model.mil': 'program',
      'Encoder.mlmodelc/weights/weight.bin': 'twelve bytes',
    },
  });
  const bundle = join(folder.path, 'Encoder.mlmodelc');
  const inventory = new ModelInventory([
    discoverer('app-folders', [stored('Hex', 'encoder', 'owner', bundle)]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => [model.files[0].format, model.bytes]),
    [['coreml', 'program'.length + 'twelve bytes'.length]],
  );
});

void test.each(
  [
    { name: 'model.gguf', bytes: Buffer.from('not a model at all') },
    {
      name: 'model.bin',
      bytes: Buffer.from('PK\u0003\u0004', 'latin1').subarray(0, 2),
    },
    { name: 'README.md', bytes: Buffer.from('# a model card') },
    { name: '._model.onnx_data', bytes: Buffer.from([0, 5, 22, 7]) },
    { name: '._Encoder.mlmodel', bytes: Buffer.from([0, 5, 22, 7]) },
  ],
  ({ name, bytes }) =>
    test(`${name} whose bytes match no format is no model and no problem`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('models-', {
        files: { [name]: bytes },
      });
      const inventory = new ModelInventory([
        discoverer('disk-walk', [
          stored('disk walk', name, 'loose', join(folder.path, name)),
        ]),
      ]);

      // Act
      const result = await inventory.list(new AbortController().signal);

      // Assert
      assert.deepEqual(result, { models: [], unattached: [], problems: [] });
    }),
);

test('a stored model whose only model part matches no format is no model, though its projector does', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'weights.bin': 'not a model', 'mmproj.gguf': llama },
  });
  const inventory = new ModelInventory([
    discoverer('hugging-face-cache', [
      {
        kind: 'stored',
        source: 'Hugging Face',
        id: 'org/model',
        claim: 'owner',
        parts: [
          { path: join(folder.path, 'weights.bin'), role: 'model' },
          { path: join(folder.path, 'mmproj.gguf'), role: 'projector' },
        ],
      },
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(models, []);
});

test('models are sorted by the id of their first name', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: {
      'b.gguf': llama,
      'a.gguf': gguf({ 'general.architecture': 'qwen2' }),
    },
  });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'b', 'loose', join(folder.path, 'b.gguf')),
      stored('disk walk', 'a', 'loose', join(folder.path, 'a.gguf')),
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => model.names[0].id),
    ['a', 'b'],
  );
});

test('two owners of one file give the same inventory in either order of the discoverers', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'blobs/sha256-1': llama },
  });
  const blob = join(folder.path, 'blobs/sha256-1');
  const snapshot = join(folder.path, 'model.gguf');
  await symlink(blob, snapshot);
  const ollama = discoverer('ollama', [
    stored('Ollama', 'llama:latest', 'owner', blob),
  ]);
  const cache = discoverer('hugging-face-cache', [
    stored('Hugging Face', 'org/llama:Q4_K_M', 'owner', snapshot),
  ]);

  // Act
  const first = await new ModelInventory([ollama, cache]).list(
    new AbortController().signal,
  );
  const second = await new ModelInventory([cache, ollama]).list(
    new AbortController().signal,
  );

  // Assert
  assert.deepEqual(first, second);
  assert.equal(first.models[0]?.files[0].path, snapshot);
});

test('a part that is a socket is no model and no problem, since only a regular file is opened', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-');
  const socket = join(folder.path, 'model.gguf');
  await using server = createServer();
  server.listen(socket);
  await once(server, 'listening');
  const inventory = new ModelInventory([
    discoverer('disk-walk', [stored('disk walk', 'model', 'loose', socket)]),
  ]);

  // Act
  const result = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(result, { models: [], unattached: [], problems: [] });
});

test('an abort while the reads wait settles the list with its reason before they return', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': llama },
  });
  // Platform setup no operation exposes: a key derivation on each thread of
  // libuv's pool holds every stat and read of the list for about a second,
  // as a hung network mount would.
  const threads = Number(process.env['UV_THREADPOOL_SIZE'] ?? 4);
  // A thread is released when its derivation settles, before the read that
  // waits for it runs.
  let released = false;
  const held = Promise.all(
    Array.from({ length: threads }, async () => {
      await derive('password', 'salt', 4_000_000, 64, 'sha512');
      released = true;
    }),
  );
  const reason = new Error('the caller gave up');
  const controller = new AbortController();
  const discovered = new Latch();
  const inventory = new ModelInventory([
    {
      name: 'disk-walk',
      async *discover() {
        yield stored(
          'disk walk',
          'model',
          'loose',
          join(folder.path, 'model.gguf'),
        );
        discovered.open();
      },
    },
  ]);
  try {
    // Act
    const listing = inventory.list(controller.signal);
    await discovered.wait();
    await setImmediate();
    controller.abort(reason);

    // Assert
    await assert.rejects(listing, (error) => error === reason && !released);
  } finally {
    await held;
  }
});

test('a link loop is a part that went away, and a served file behind one is unresolved', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-');
  const loop = join(folder.path, 'loop.gguf');
  const back = join(folder.path, 'back.gguf');
  await symlink(back, loop);
  await symlink(loop, back);
  const running = served({ kind: 'file', path: loop });
  const inventory = new ModelInventory([
    discoverer('disk-walk', [stored('disk walk', 'loop', 'loose', loop)]),
    discoverer('llama-cpp-router', [running]),
  ]);

  // Act
  const result = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(result, {
    models: [],
    unattached: [],
    problems: [{ kind: 'runs-unresolved', served: running }],
  });
});

test('one stored model that names one file by two paths has the file once', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': llama },
  });
  const file = join(folder.path, 'model.gguf');
  const alias = join(folder.path, 'alias.gguf');
  await symlink(file, alias);
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'model', 'loose', file, alias),
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => model.files.map((each) => each.path)),
    [[file]],
  );
});

test('a model with two parts has the bytes of both', async () => {
  // Arrange
  const whisper = gguf({ 'general.architecture': 'whisper' });
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'part-1.gguf': llama, 'part-2.gguf': whisper },
  });
  const inventory = new ModelInventory([
    discoverer('hugging-face-cache', [
      stored(
        'Hugging Face',
        'org/model',
        'owner',
        join(folder.path, 'part-1.gguf'),
        join(folder.path, 'part-2.gguf'),
      ),
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => model.bytes),
    [llama.byteLength + whisper.byteLength],
  );
});

test('a projector part is a file of its model with the role projector', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': llama, 'mmproj.gguf': llama },
  });
  const inventory = new ModelInventory([
    discoverer('hugging-face-cache', [
      {
        kind: 'stored',
        source: 'Hugging Face',
        id: 'org/model',
        claim: 'owner',
        parts: [
          { path: join(folder.path, 'model.gguf'), role: 'model' },
          { path: join(folder.path, 'mmproj.gguf'), role: 'projector' },
        ],
      },
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => model.files.map((file) => [file.path, file.role])),
    [
      [
        [join(folder.path, 'model.gguf'), 'model'],
        [join(folder.path, 'mmproj.gguf'), 'projector'],
      ],
    ],
  );
});

test('two owners of one model file with different parts give one model with the files of both', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': llama, 'mmproj.gguf': llama },
  });
  const model = join(folder.path, 'model.gguf');
  const projector = join(folder.path, 'mmproj.gguf');
  const inventory = new ModelInventory([
    discoverer('hugging-face-cache', [
      stored('Hugging Face', 'org/model', 'owner', model),
    ]),
    discoverer('ollama', [
      {
        kind: 'stored',
        source: 'Ollama',
        id: 'model:latest',
        claim: 'owner',
        parts: [
          { path: model, role: 'model' },
          { path: projector, role: 'projector' },
        ],
      },
    ]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((each) => each.files.map((file) => [file.path, file.role])),
    [
      [
        [model, 'model'],
        [projector, 'projector'],
      ],
    ],
  );
});

test('a loose model that shares one of its files with an owner keeps only the files no owner names', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'shared.gguf': llama, 'own.gguf': llama },
  });
  const shared = join(folder.path, 'shared.gguf');
  const own = join(folder.path, 'own.gguf');
  const inventory = new ModelInventory([
    discoverer('disk-walk', [
      stored('disk walk', 'walked', 'loose', shared, own),
    ]),
    discoverer('app-folders', [stored('Hex', 'owned', 'owner', shared)]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => [
      model.names.map((name) => name.id),
      model.files.map((file) => file.path),
    ]),
    [
      [['owned'], [shared]],
      [['walked'], [own]],
    ],
  );
});

test('a served file that two models share is served by the first model in sorted order', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'shared.gguf': llama, 'other.gguf': llama },
  });
  const shared = join(folder.path, 'shared.gguf');
  const running = served({ kind: 'file', path: shared });
  const inventory = new ModelInventory([
    discoverer('ollama', [stored('Ollama', 'b', 'owner', shared)]),
    discoverer('hugging-face-cache', [
      stored(
        'Hugging Face',
        'a',
        'owner',
        shared,
        join(folder.path, 'other.gguf'),
      ),
    ]),
    discoverer('llama-cpp-router', [running]),
  ]);

  // Act
  const { models } = await inventory.list(new AbortController().signal);

  // Assert
  assert.deepEqual(
    models.map((model) => [model.names[0].id, model.servedBy]),
    [
      ['a', [running]],
      ['b', []],
    ],
  );
});

test('the inventory gives its stat problems, then its header problems, then its unresolved served models', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('models-', {
    files: {
      'locked/model.gguf': llama,
      'bad.gguf': ggufHead(2n ** 40n, 0n),
    },
  });
  const locked = join(folder.path, 'locked/model.gguf');
  const bad = join(folder.path, 'bad.gguf');
  const running = served({
    kind: 'file',
    path: join(folder.path, 'gone.gguf'),
  });
  const inventory = new ModelInventory([
    discoverer('llama-cpp-router', [running]),
    discoverer('disk-walk', [
      stored('disk walk', 'bad', 'loose', bad),
      stored('disk walk', 'locked', 'loose', locked),
    ]),
  ]);
  await chmod(join(folder.path, 'locked'), 0o000);
  try {
    // Act
    const { problems } = await inventory.list(new AbortController().signal);

    // Assert
    assert.deepEqual(
      problems.map((problem) => problem.kind),
      ['file-unreadable', 'gguf-unparsed', 'runs-unresolved'],
    );
  } finally {
    await chmod(join(folder.path, 'locked'), 0o755);
  }
});
