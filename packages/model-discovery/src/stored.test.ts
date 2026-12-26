import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { dirname, join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import {
  AppFolders,
  type Discoverer,
  type Finding,
  HuggingFaceCache,
  LmStudio,
  ModelInventory,
  Ollama,
} from './index.ts';

function discover(discoverer: Discoverer, signal: AbortSignal) {
  return Array.fromAsync(discoverer.discover(signal));
}

/**
 * An HTTP server on a free loopback port that answers a GET of each path of
 * `routes` with its JSON body, and 404 to any other request.
 */
async function jsonServer(
  routes: Readonly<Record<string, unknown>>,
): Promise<AsyncDisposable & { readonly origin: string }> {
  const server = createServer((request, response) => {
    const body = request.url === undefined ? undefined : routes[request.url];
    response.statusCode = body === undefined ? 404 : 200;
    response.setHeader('content-type', 'application/json');
    response.end(body === undefined ? '' : JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address instanceof Object);
  return {
    origin: `http://127.0.0.1:${address.port}`,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

/** The 16 first bytes of a safetensors file: a header length of 8, then `{`. */
const safetensors = Buffer.concat([
  Buffer.from([8, 0, 0, 0, 0, 0, 0, 0]),
  Buffer.from('{"a":1}  '),
]);

const commits = {
  main: 'a'.repeat(40),
  old: 'b'.repeat(40),
  audio: 'c'.repeat(40),
};

/** Links each snapshot file to a blob of its own, as the hub cache does. */
async function snapshot(
  repo: string,
  commit: string,
  names: readonly string[],
): Promise<(name: string) => string> {
  const at = (name: string) => join(repo, 'snapshots', commit, name);
  for (const [index, name] of names.entries()) {
    await mkdir(dirname(at(name)), { recursive: true });
    await symlink(
      join(repo, 'blobs', `${commit.slice(0, 1)}${index}`),
      at(name),
    );
  }
  return at;
}

test('the Hugging Face cache gives a model per revision and GGUF quantization, with a revision that no ref names by its commit', async (t) => {
  // Arrange
  await using cache = await new TemporaryFiles().directory('hub-', {
    files: {
      [`models--org--repo/refs/main`]: commits.main,
      'models--org--repo/blobs/a0': 'x',
    },
  });
  const repo = join(cache.path, 'models--org--repo');
  const audio = join(cache.path, 'models--org--audio');
  const main = await snapshot(repo, commits.main, [
    'config.json',
    'mmproj-model-f16.gguf',
    'model-Q4_K_M.gguf',
    'model-Q8_0.gguf',
    'onnx/model.onnx',
  ]);
  const old = await snapshot(repo, commits.old, ['model-Q4_K_M.gguf']);
  const lfm = await snapshot(audio, commits.audio, [
    'LFM2.5-Audio-Q4_0.gguf',
    'mmproj-LFM2.5-Audio-Q4_0.gguf',
    'tokenizer-LFM2.5-Audio-Q4_0.gguf',
    'vocoder-LFM2.5-Audio-Q4_0.gguf',
  ]);

  // Act
  const findings = await discover(
    new HuggingFaceCache({ cacheDir: cache.path }),
    t.signal,
  );

  // Assert
  const owner = {
    kind: 'stored',
    source: 'Hugging Face',
    claim: 'owner',
  } as const;
  assert.deepEqual(findings, [
    {
      ...owner,
      id: 'org/audio@ccccccc:Q4_0',
      parts: [
        { path: lfm('LFM2.5-Audio-Q4_0.gguf'), role: 'model' },
        { path: lfm('mmproj-LFM2.5-Audio-Q4_0.gguf'), role: 'projector' },
        { path: lfm('tokenizer-LFM2.5-Audio-Q4_0.gguf'), role: 'tokenizer' },
        { path: lfm('vocoder-LFM2.5-Audio-Q4_0.gguf'), role: 'vocoder' },
      ],
    },
    {
      ...owner,
      id: 'org/repo:Q4_K_M',
      parts: [
        { path: main('model-Q4_K_M.gguf'), role: 'model' },
        { path: main('mmproj-model-f16.gguf'), role: 'projector' },
      ],
    },
    {
      ...owner,
      id: 'org/repo:Q8_0',
      parts: [{ path: main('model-Q8_0.gguf'), role: 'model' }],
    },
    {
      ...owner,
      id: 'org/repo',
      parts: [
        { path: main('config.json'), role: 'model' },
        { path: main('onnx/model.onnx'), role: 'model' },
      ],
    },
    {
      ...owner,
      id: 'org/repo@bbbbbbb:Q4_K_M',
      parts: [{ path: old('model-Q4_K_M.gguf'), role: 'model' }],
    },
  ] satisfies Finding[]);
});

test('a Hugging Face cache folder that is not there gives no finding', async (t) => {
  // Arrange
  await using home = await new TemporaryFiles().directory('home-');

  // Act
  const findings = await discover(
    new HuggingFaceCache({ cacheDir: join(home.path, 'hub') }),
    t.signal,
  );

  // Assert
  assert.deepEqual(findings, []);
});

/** An Ollama models folder with a manifest that names its blobs, as `ollama pull` writes it. */
function ollamaManifest(layers: ReadonlyArray<readonly [string, string]>) {
  return JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: {
      mediaType: 'application/vnd.docker.container.image.v1+json',
      digest: `sha256:${'0'.repeat(64)}`,
      size: 1,
    },
    layers: layers.map(([mediaType, digest]) => ({
      mediaType,
      digest: `sha256:${digest}`,
      size: 1,
    })),
  });
}

const digests = {
  model: '1'.repeat(64),
  projector: '2'.repeat(64),
  license: '3'.repeat(64),
  other: '4'.repeat(64),
};

test('Ollama gives a model per manifest, its layers as parts, named as ollama list names it', async (t) => {
  // Arrange
  await using models = await new TemporaryFiles().directory('ollama-', {
    files: {
      'manifests/registry.ollama.ai/library/llava/latest': ollamaManifest([
        ['application/vnd.ollama.image.model', digests.model],
        ['application/vnd.ollama.image.projector', digests.projector],
        ['application/vnd.ollama.image.license', digests.license],
      ]),
      'manifests/hf.co/org/repo/Q4_K_M': ollamaManifest([
        ['application/vnd.ollama.image.model', digests.other],
      ]),
      'manifests/registry.ollama.ai/library/broken/latest': '{',
    },
  });
  const blob = (digest: string) =>
    join(models.path, 'blobs', `sha256-${digest}`);
  const port = await closedPort();

  // Act
  const findings = await discover(
    new Ollama({
      modelsDir: models.path,
      endpoint: { kind: 'fixed', origin: `http://127.0.0.1:${port}` },
      clock: globalThis,
    }),
    t.signal,
  );

  // Assert
  const owner = { kind: 'stored', source: 'Ollama', claim: 'owner' } as const;
  assert.deepEqual(findings, [
    {
      ...owner,
      id: 'hf.co/org/repo:Q4_K_M',
      parts: [{ path: blob(digests.other), role: 'model' }],
    },
    {
      ...owner,
      id: 'llava:latest',
      parts: [
        { path: blob(digests.model), role: 'model' },
        { path: blob(digests.projector), role: 'projector' },
      ],
    },
    {
      kind: 'server-unreachable',
      discoverer: 'ollama',
      origin: `http://127.0.0.1:${port}`,
      code: 'ECONNREFUSED',
    },
  ] satisfies Finding[]);
});

/** A port that nothing listens on: a server's, after it closed. */
async function closedPort(): Promise<number> {
  const server = createTcpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address instanceof Object);
  server.close();
  await once(server, 'close');
  return address.port;
}

test("Ollama's loaded model joins its own stored model, and a loose claim of the same blob gives way to it", async (t) => {
  // Arrange
  await using models = await new TemporaryFiles().directory('ollama-', {
    files: {
      'manifests/registry.ollama.ai/library/qwen3/8b': ollamaManifest([
        ['application/vnd.ollama.image.model', digests.model],
      ]),
      [`blobs/sha256-${digests.model}`]: safetensors,
    },
  });
  const blob = join(models.path, 'blobs', `sha256-${digests.model}`);
  await using server = await jsonServer({
    '/api/ps': {
      models: [
        {
          name: 'qwen3:8b',
          model: 'qwen3:8b',
          size: 1,
          digest: digests.model,
          expires_at: '2026-12-17T12:00:00Z',
          size_vram: 1,
        },
      ],
    },
  });
  const walk: Discoverer = {
    name: 'disk-walk',
    async *discover() {
      yield {
        kind: 'stored',
        source: 'disk walk',
        id: `sha256-${digests.model}`,
        claim: 'loose',
        parts: [{ path: blob, role: 'model' }],
      };
    },
  };
  const ollama = new Ollama({
    modelsDir: models.path,
    endpoint: { kind: 'fixed', origin: server.origin },
    clock: globalThis,
  });

  // Act
  const inventory = await new ModelInventory([walk, ollama]).list(t.signal);

  // Assert
  assert.deepEqual(
    inventory.models.map((model) => ({
      names: model.names,
      servedBy: model.servedBy.map(({ name, origin }) => ({ name, origin })),
    })),
    [
      {
        names: [{ source: 'Ollama', id: 'qwen3:8b', claim: 'owner' }],
        servedBy: [{ name: 'qwen3:8b', origin: server.origin }],
      },
    ],
  );
  assert.deepEqual(inventory.problems, []);
});

test("LM Studio gives a model per GGUF quantization of a publisher's repo folder, and its loaded models from /api/v0/models", async (t) => {
  // Arrange
  await using models = await new TemporaryFiles().directory('lmstudio-', {
    files: {
      'lmstudio-community/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf': 'x',
      'lmstudio-community/Qwen3-8B-GGUF/Qwen3-8B-Q8_0.gguf': 'x',
      'lmstudio-community/Qwen3-8B-GGUF/mmproj-Qwen3-8B-F16.gguf': 'x',
      'lmstudio-community/Qwen3-8B-GGUF/README.md': 'x',
    },
  });
  const folder = join(models.path, 'lmstudio-community/Qwen3-8B-GGUF');
  await using server = await jsonServer({
    '/api/v0/models': {
      object: 'list',
      data: [
        { id: 'lmstudio-community/Qwen3-8B-GGUF:Q8_0', state: 'loaded' },
        { id: 'text-embedding-nomic', state: 'loaded' },
        { id: 'gemma-3', state: 'not-loaded' },
      ],
    },
  });

  // Act
  const findings = await discover(
    new LmStudio({
      modelsDir: models.path,
      endpoint: { kind: 'fixed', origin: server.origin },
      clock: globalThis,
    }),
    t.signal,
  );

  // Assert
  const owner = {
    kind: 'stored',
    source: 'LM Studio',
    claim: 'owner',
  } as const;
  const served = {
    kind: 'served',
    source: 'LM Studio',
    origin: server.origin,
    status: 'loaded',
  } as const;
  assert.deepEqual(findings, [
    {
      ...owner,
      id: 'lmstudio-community/Qwen3-8B-GGUF:Q4_K_M',
      parts: [
        { path: join(folder, 'Qwen3-8B-Q4_K_M.gguf'), role: 'model' },
        { path: join(folder, 'mmproj-Qwen3-8B-F16.gguf'), role: 'projector' },
      ],
    },
    {
      ...owner,
      id: 'lmstudio-community/Qwen3-8B-GGUF:Q8_0',
      parts: [{ path: join(folder, 'Qwen3-8B-Q8_0.gguf'), role: 'model' }],
    },
    {
      ...served,
      name: 'lmstudio-community/Qwen3-8B-GGUF:Q8_0',
      runs: {
        kind: 'stored',
        source: 'LM Studio',
        id: 'lmstudio-community/Qwen3-8B-GGUF:Q8_0',
      },
    },
    { ...served, name: 'text-embedding-nomic', runs: { kind: 'unknown' } },
  ] satisfies Finding[]);
});

void test.each(
  [
    {
      name: 'Ollama',
      problem: 'ollama',
      of: (modelsDir: string, origin: string): Discoverer =>
        new Ollama({
          modelsDir,
          endpoint: { kind: 'fixed', origin },
          clock: globalThis,
        }),
    },
    {
      name: 'LmStudio',
      problem: 'lm-studio',
      of: (modelsDir: string, origin: string): Discoverer =>
        new LmStudio({
          modelsDir,
          endpoint: { kind: 'fixed', origin },
          clock: globalThis,
        }),
    },
  ],
  ({ name, problem, of }) =>
    test(`${name}: a models folder that is not there and a refused server give only a server-unreachable problem`, async (t) => {
      // Arrange
      await using home = await new TemporaryFiles().directory('home-');
      const origin = `http://127.0.0.1:${await closedPort()}`;

      // Act
      const findings = await discover(
        of(join(home.path, 'models'), origin),
        t.signal,
      );

      // Assert
      assert.deepEqual(findings, [
        {
          kind: 'server-unreachable',
          discoverer: problem,
          origin,
          code: 'ECONNREFUSED',
        },
      ] satisfies Finding[]);
    }),
);

test('app folders give an owner model of each app for its folders and its bundle, and skip the folders that are not there', async (t) => {
  // Arrange
  const megabyte = new Uint8Array(1024 * 1024);
  await using home = await new TemporaryFiles().directory('home-', {
    files: {
      'Library/Application Support/Dia/optimization_guide/model.tflite': 'x',
      'Library/Application Support/Dia/notes.txt': 'x',
      'Library/Application Support/com.pais.handy/models/whisper-small.bin':
        megabyte,
      'Library/Application Support/Voice/models/ggml-base.bin': megabyte,
      'Library/Application Support/Voice/models/tiny.bin': 'x',
      '.agent-browser/profiles/work/segmenter.onnx': 'x',
      '.agent-browser/profiles/work/segmenter.onnx_data': 'x',
      '.cache/huggingface/transformers-js/onnx-community/whisper/config.json':
        '{}',
      '.cache/huggingface/transformers-js/onnx-community/whisper/onnx/model.onnx':
        'x',
      'Applications/Notes.app/Contents/Resources/ocr.mlmodelc/coremldata.bin':
        'x',
    },
  });
  const at = (path: string) => join(home.path, path);

  // Act
  const findings = await discover(
    new AppFolders({
      home: home.path,
      applications: [at('Applications'), at('Missing Applications')],
    }),
    t.signal,
  );

  // Assert
  const owner = { kind: 'stored', claim: 'owner' } as const;
  assert.deepEqual(findings, [
    {
      ...owner,
      source: 'Handy',
      id: 'whisper-small',
      parts: [
        {
          path: at(
            'Library/Application Support/com.pais.handy/models/whisper-small.bin',
          ),
          role: 'model',
        },
      ],
    },
    {
      ...owner,
      source: 'transformers.js',
      id: 'onnx-community/whisper',
      parts: [
        {
          path: at(
            '.cache/huggingface/transformers-js/onnx-community/whisper/onnx/model.onnx',
          ),
          role: 'model',
        },
      ],
    },
    {
      ...owner,
      source: 'Dia',
      id: 'model',
      parts: [
        {
          path: at(
            'Library/Application Support/Dia/optimization_guide/model.tflite',
          ),
          role: 'model',
        },
      ],
    },
    {
      ...owner,
      source: 'agent-browser',
      id: 'segmenter',
      parts: [
        {
          path: at('.agent-browser/profiles/work/segmenter.onnx'),
          role: 'model',
        },
        {
          path: at('.agent-browser/profiles/work/segmenter.onnx_data'),
          role: 'model',
        },
      ],
    },
    {
      ...owner,
      source: 'Voice',
      id: 'ggml-base',
      parts: [
        {
          path: at('Library/Application Support/Voice/models/ggml-base.bin'),
          role: 'model',
        },
      ],
    },
    {
      ...owner,
      source: 'Notes',
      id: 'ocr',
      parts: [
        {
          path: at('Applications/Notes.app/Contents/Resources/ocr.mlmodelc'),
          role: 'model',
        },
      ],
    },
  ] satisfies Finding[]);
});

test('an app folder that refuses its read is a folder-unreadable problem, and the models beside it are still found', async (t) => {
  // Arrange
  if (process.getuid?.() === 0) {
    t.skip('root reads a folder of mode 000');
    return;
  }
  await using home = await new TemporaryFiles().directory('home-', {
    files: {
      'Library/Application Support/Dia/model.tflite': 'x',
      'Library/Application Support/Dia/locked/hidden.tflite': 'x',
    },
  });
  const locked = join(home.path, 'Library/Application Support/Dia/locked');
  await chmod(locked, 0o000);
  try {
    // Act
    const findings = await discover(
      new AppFolders({ home: home.path, applications: [] }),
      t.signal,
    );

    // Assert
    assert.deepEqual(findings, [
      {
        kind: 'folder-unreadable',
        discoverer: 'app-folders',
        path: locked,
        code: 'EACCES',
      },
      {
        kind: 'stored',
        source: 'Dia',
        id: 'model',
        claim: 'owner',
        parts: [
          {
            path: join(
              home.path,
              'Library/Application Support/Dia/model.tflite',
            ),
            role: 'model',
          },
        ],
      },
    ] satisfies Finding[]);
  } finally {
    await chmod(locked, 0o755);
  }
});

test('a Hugging Face revision that refs/main names has the repo id, and one that only other refs name has the first of them by code units', async (t) => {
  // Arrange
  const pr = { one: 'd'.repeat(40), many: 'e'.repeat(40) };
  await using cache = await new TemporaryFiles().directory('hub-', {
    files: {
      'models--org--repo/refs/main': commits.main,
      'models--org--repo/refs/refs/pr/1': pr.one,
      'models--org--repo/refs/refs/pr/3': pr.many,
      'models--org--repo/refs/refs/pr/12': pr.many,
    },
  });
  const repo = join(cache.path, 'models--org--repo');
  const main = await snapshot(repo, commits.main, ['model-Q4_K_M.gguf']);
  const one = await snapshot(repo, pr.one, ['model-Q4_K_M.gguf']);
  const many = await snapshot(repo, pr.many, ['model-Q4_K_M.gguf']);

  // Act
  const findings = await discover(
    new HuggingFaceCache({ cacheDir: cache.path }),
    t.signal,
  );

  // Assert
  const owner = {
    kind: 'stored',
    source: 'Hugging Face',
    claim: 'owner',
  } as const;
  assert.deepEqual(findings, [
    {
      ...owner,
      id: 'org/repo:Q4_K_M',
      parts: [{ path: main('model-Q4_K_M.gguf'), role: 'model' }],
    },
    {
      ...owner,
      id: 'org/repo@refs/pr/1:Q4_K_M',
      parts: [{ path: one('model-Q4_K_M.gguf'), role: 'model' }],
    },
    {
      ...owner,
      id: 'org/repo@refs/pr/12:Q4_K_M',
      parts: [{ path: many('model-Q4_K_M.gguf'), role: 'model' }],
    },
  ] satisfies Finding[]);
});

test('a Hugging Face repo folder that is a link is read, and a datasets folder and a repo with no snapshots give nothing', async (t) => {
  // Arrange
  await using cache = await new TemporaryFiles().directory('hub-', {
    files: {
      'models--org--empty/refs/main': commits.main,
      'datasets--org--data/refs/main': commits.main,
    },
  });
  await using disk = await new TemporaryFiles().directory('disk-');
  const moved = join(disk.path, 'models--org--moved');
  await snapshot(moved, commits.main, ['model-Q4_K_M.gguf']);
  await snapshot(join(cache.path, 'datasets--org--data'), commits.main, [
    'model-Q4_K_M.gguf',
  ]);
  await symlink(moved, join(cache.path, 'models--org--moved'));

  // Act
  const findings = await discover(
    new HuggingFaceCache({ cacheDir: cache.path }),
    t.signal,
  );

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'stored',
      source: 'Hugging Face',
      id: 'org/moved@aaaaaaa:Q4_K_M',
      claim: 'owner',
      parts: [
        {
          path: join(
            cache.path,
            'models--org--moved/snapshots',
            commits.main,
            'model-Q4_K_M.gguf',
          ),
          role: 'model',
        },
      ],
    },
  ] satisfies Finding[]);
});

void test.each(
  [
    { files: ['model-BF16.gguf'], quantization: 'BF16' },
    { files: ['model-f16.gguf'], quantization: 'F16' },
    { files: ['model.F32.gguf'], quantization: 'F32' },
    { files: ['model_FP16.gguf'], quantization: 'FP16' },
    { files: ['model-MXFP4.gguf'], quantization: 'MXFP4' },
    {
      files: [
        'model-Q4_K_M-00001-of-00002.gguf',
        'model-Q4_K_M-00002-of-00002.gguf',
      ],
      quantization: 'Q4_K_M',
    },
  ],
  ({ files, quantization }) =>
    test(`the Hugging Face GGUFs ${files.join(', ')} are the quantization ${quantization}`, async (t) => {
      // Arrange
      await using cache = await new TemporaryFiles().directory('hub-', {
        files: { 'models--org--repo/refs/main': commits.main },
      });
      const at = await snapshot(
        join(cache.path, 'models--org--repo'),
        commits.main,
        files,
      );

      // Act
      const findings = await discover(
        new HuggingFaceCache({ cacheDir: cache.path }),
        t.signal,
      );

      // Assert
      assert.deepEqual(findings, [
        {
          kind: 'stored',
          source: 'Hugging Face',
          id: `org/repo:${quantization}`,
          claim: 'owner',
          parts: files.map((name) => ({ path: at(name), role: 'model' })),
        },
      ]);
    }),
);

test("Ollama names a model of another namespace with it, gives an adapter layer as a part, and lists ps's models as loaded", async (t) => {
  // Arrange
  await using models = await new TemporaryFiles().directory('ollama-', {
    files: {
      'manifests/registry.ollama.ai/user/model/tag': ollamaManifest([
        ['application/vnd.ollama.image.model', digests.model],
        ['application/vnd.ollama.image.adapter', digests.other],
      ]),
    },
  });
  const blob = (digest: string) =>
    join(models.path, 'blobs', `sha256-${digest}`);
  await using server = await jsonServer({
    '/api/ps': {
      models: [
        {
          name: 'user/model:tag',
          model: 'user/model:tag',
          size: 1,
          digest: digests.model,
          expires_at: '2026-12-17T12:00:00Z',
          size_vram: 1,
        },
      ],
    },
  });

  // Act
  const findings = await discover(
    new Ollama({
      modelsDir: models.path,
      endpoint: { kind: 'fixed', origin: server.origin },
      clock: globalThis,
    }),
    t.signal,
  );

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'stored',
      source: 'Ollama',
      id: 'user/model:tag',
      claim: 'owner',
      parts: [
        { path: blob(digests.model), role: 'model' },
        { path: blob(digests.other), role: 'adapter' },
      ],
    },
    {
      kind: 'served',
      source: 'Ollama',
      origin: server.origin,
      name: 'user/model:tag',
      status: 'loaded',
      runs: { kind: 'stored', source: 'Ollama', id: 'user/model:tag' },
    },
  ] satisfies Finding[]);
});

void test.each(
  [
    { name: 'fails the schema', manifest: JSON.stringify({ layers: 'x' }) },
    {
      name: 'has no model layer',
      manifest: ollamaManifest([
        ['application/vnd.ollama.image.license', digests.license],
      ]),
    },
  ],
  ({ name, manifest }) =>
    test(`Ollama skips a manifest that ${name}, and a ps answer that is not a 2xx lists nothing and writes nothing to the console`, async (t) => {
      // Arrange
      await using models = await new TemporaryFiles().directory('ollama-', {
        files: { 'manifests/registry.ollama.ai/library/odd/latest': manifest },
      });
      await using server = await jsonServer({});
      // A host prints its inventory as JSON on stdout; a line from a client library would break it.
      const source = `
        import { Ollama } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
        const findings = await Array.fromAsync(
          new Ollama({
            modelsDir: ${JSON.stringify(models.path)},
            endpoint: { kind: 'fixed', origin: ${JSON.stringify(server.origin)} },
            clock: globalThis,
          }).discover(new AbortController().signal),
        );
        process.send({ type: 'findings', findings });
      `;

      // Act
      await using child = await new NodeCommand(source, {
        env: process.env,
        clock: globalThis,
      }).start({ signal: t.signal });
      const [message, stdout] = await Promise.all([
        child.next('findings', { signal: t.signal }),
        Array.fromAsync(child.process.lines()),
      ]);

      // Assert
      assert.deepEqual(
        { findings: message['findings'], stdout },
        { findings: [], stdout: [] },
      );
    }),
);

test('an Ollama manifests folder that refuses its read is a folder-unreadable problem, and the manifests beside it are still read', async (t) => {
  // Arrange
  if (process.getuid?.() === 0) {
    t.skip('root reads a folder of mode 000');
    return;
  }
  await using models = await new TemporaryFiles().directory('ollama-', {
    files: {
      'manifests/registry.ollama.ai/library/llava/latest': ollamaManifest([
        ['application/vnd.ollama.image.model', digests.model],
      ]),
      'manifests/hf.co/org/repo/Q4_K_M': ollamaManifest([
        ['application/vnd.ollama.image.model', digests.other],
      ]),
    },
  });
  const locked = join(models.path, 'manifests/registry.ollama.ai');
  const port = await closedPort();
  await chmod(locked, 0o000);
  try {
    // Act
    const findings = await discover(
      new Ollama({
        modelsDir: models.path,
        endpoint: { kind: 'fixed', origin: `http://127.0.0.1:${port}` },
        clock: globalThis,
      }),
      t.signal,
    );

    // Assert
    assert.deepEqual(findings, [
      {
        kind: 'folder-unreadable',
        discoverer: 'ollama',
        path: locked,
        code: 'EACCES',
      },
      {
        kind: 'stored',
        source: 'Ollama',
        id: 'hf.co/org/repo:Q4_K_M',
        claim: 'owner',
        parts: [
          {
            path: join(models.path, 'blobs', `sha256-${digests.other}`),
            role: 'model',
          },
        ],
      },
      {
        kind: 'server-unreachable',
        discoverer: 'ollama',
        origin: `http://127.0.0.1:${port}`,
        code: 'ECONNREFUSED',
      },
    ] satisfies Finding[]);
  } finally {
    await chmod(locked, 0o755);
  }
});

test('LM Studio skips hidden publisher and repo folders and a repo folder with no model file', async (t) => {
  // Arrange
  await using models = await new TemporaryFiles().directory('lmstudio-', {
    files: {
      '.cache/repo/model-Q4_K_M.gguf': 'x',
      'publisher/.hidden/model-Q4_K_M.gguf': 'x',
      'publisher/empty/README.md': 'x',
    },
  });
  const origin = `http://127.0.0.1:${await closedPort()}`;

  // Act
  const findings = await discover(
    new LmStudio({
      modelsDir: models.path,
      endpoint: { kind: 'fixed', origin },
      clock: globalThis,
    }),
    t.signal,
  );

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'server-unreachable',
      discoverer: 'lm-studio',
      origin,
      code: 'ECONNREFUSED',
    },
  ] satisfies Finding[]);
});

void test.each(
  [
    { folder: '.omlx', source: 'oMLX' },
    { folder: 'Library/Application Support/hex', source: 'Hex' },
    { folder: 'models/handy', source: 'Handy' },
    {
      folder: 'Library/Application Support/com.pais.handy/models',
      source: 'Handy',
    },
    { folder: '.cache/huggingface/transformers-js', source: 'transformers.js' },
    { folder: '.cache/memory-curator', source: 'memory-curator' },
    { folder: 'Library/Application Support/Dia', source: 'Dia' },
    { folder: 'Library/Application Support/Google', source: 'Google Chrome' },
    { folder: '.agent-browser/profiles/work', source: 'agent-browser' },
    {
      folder: 'Library/Group Containers/group.com.apple.notes',
      source: 'macOS',
    },
    { folder: 'Library/Trial', source: 'macOS' },
    { folder: 'Library/Caches/com.apple.siri', source: 'macOS' },
    { folder: 'Library/Application Support/Codex', source: 'Codex' },
    { folder: 'Library/Application Support/Voice/models', source: 'Voice' },
  ],
  ({ folder, source }) =>
    test(`a model in ${folder} is an owner model of ${source}`, async (t) => {
      // Arrange
      await using home = await new TemporaryFiles().directory('home-', {
        files: { [`${folder}/model.gguf`]: 'x' },
      });

      // Act
      const findings = await discover(
        new AppFolders({ home: home.path, applications: [] }),
        t.signal,
      );

      // Assert
      assert.deepEqual(findings, [
        {
          kind: 'stored',
          source,
          id: 'model',
          claim: 'owner',
          parts: [
            { path: join(home.path, folder, 'model.gguf'), role: 'model' },
          ],
        },
      ] satisfies Finding[]);
    }),
);

void test.each(
  [
    {
      name: 'a folder with config.json is one model of the files beside it',
      files: {
        'config.json': '{}',
        'model.safetensors': 'x',
        'model.onnx': 'x',
      },
      links: {},
      models: [{ id: 'Dia', parts: ['model.onnx', 'model.safetensors'] }],
    },
    {
      name: 'single files come out by name, not in the order of the listing',
      files: { 'z.gguf': 'x', 'a.gguf': 'x', 'm.gguf': 'x' },
      links: {},
      models: [
        { id: 'a', parts: ['a.gguf'] },
        { id: 'm', parts: ['m.gguf'] },
        { id: 'z', parts: ['z.gguf'] },
      ],
    },
    {
      name: 'a .git folder is not walked',
      files: { '.git/lfs/objects/model.gguf': 'x', 'model.gguf': 'x' },
      links: {},
      models: [{ id: 'model', parts: ['model.gguf'] }],
    },
    {
      name: 'a link that leads nowhere is no model',
      files: { 'model.gguf': 'x' },
      links: { 'broken.gguf': 'gone.gguf' },
      models: [{ id: 'model', parts: ['model.gguf'] }],
    },
    {
      name: 'an upper-case extension is a model extension',
      files: { 'MODEL.GGUF': 'x' },
      links: {},
      models: [{ id: 'MODEL', parts: ['MODEL.GGUF'] }],
    },
    {
      name: 'an AppleDouble file does not join an ONNX graph',
      files: { 'seg.onnx': 'x', '._seg.onnx_data': 'x' },
      links: {},
      models: [
        { id: '._seg', parts: ['._seg.onnx_data'] },
        { id: 'seg', parts: ['seg.onnx'] },
      ],
    },
    {
      name: 'a model beside a transducer is a model of its own',
      files: {
        'voice/encoder.int8.onnx': 'x',
        'voice/decoder.int8.onnx': 'x',
        'voice/joiner.int8.onnx': 'x',
        'voice/silero_vad_v5.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'voice',
          parts: [
            'voice/decoder.int8.onnx',
            'voice/encoder.int8.onnx',
            'voice/joiner.int8.onnx',
          ],
        },
        { id: 'silero_vad_v5', parts: ['voice/silero_vad_v5.onnx'] },
      ],
    },
    {
      name: 'a transducer in several precisions is one model, since its int8 encoder runs with its full decoder',
      files: {
        'zipformer/encoder-epoch-99-avg-1.onnx': 'x',
        'zipformer/encoder-epoch-99-avg-1.int8.onnx': 'x',
        'zipformer/encoder-epoch-99-avg-1.int4.onnx': 'x',
        'zipformer/decoder-epoch-99-avg-1.onnx': 'x',
        'zipformer/joiner-epoch-99-avg-1.fp16.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'zipformer',
          parts: [
            'zipformer/decoder-epoch-99-avg-1.onnx',
            'zipformer/encoder-epoch-99-avg-1.int4.onnx',
            'zipformer/encoder-epoch-99-avg-1.int8.onnx',
            'zipformer/encoder-epoch-99-avg-1.onnx',
            'zipformer/joiner-epoch-99-avg-1.fp16.onnx',
          ],
        },
      ],
    },
    {
      name: 'two transducers in one folder are two models, each named after the folder and what its three names share',
      files: {
        'zipformer/encoder-chunk-16.onnx': 'x',
        'zipformer/decoder-chunk-16.onnx': 'x',
        'zipformer/joiner-chunk-16.onnx': 'x',
        'zipformer/encoder-chunk-64.onnx': 'x',
        'zipformer/decoder-chunk-64.onnx': 'x',
        'zipformer/joiner-chunk-64.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'zipformer-chunk-16',
          parts: [
            'zipformer/decoder-chunk-16.onnx',
            'zipformer/encoder-chunk-16.onnx',
            'zipformer/joiner-chunk-16.onnx',
          ],
        },
        {
          id: 'zipformer-chunk-64',
          parts: [
            'zipformer/decoder-chunk-64.onnx',
            'zipformer/encoder-chunk-64.onnx',
            'zipformer/joiner-chunk-64.onnx',
          ],
        },
      ],
    },
    {
      name: 'two transducers in folders of one name each add the folder above it',
      files: {
        'a/exp/decoder.onnx': 'x',
        'a/exp/encoder.onnx': 'x',
        'a/exp/joiner.onnx': 'x',
        'b/exp/decoder.onnx': 'x',
        'b/exp/encoder.onnx': 'x',
        'b/exp/joiner.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'a/exp',
          parts: [
            'a/exp/decoder.onnx',
            'a/exp/encoder.onnx',
            'a/exp/joiner.onnx',
          ],
        },
        {
          id: 'b/exp',
          parts: [
            'b/exp/decoder.onnx',
            'b/exp/encoder.onnx',
            'b/exp/joiner.onnx',
          ],
        },
      ],
    },
    {
      name: 'two shard sets in folders of one name each add the folder above it',
      files: {
        'a/checkpoints/model-00001-of-00002.gguf': 'x',
        'a/checkpoints/model-00002-of-00002.gguf': 'x',
        'b/checkpoints/model-00001-of-00002.gguf': 'x',
        'b/checkpoints/model-00002-of-00002.gguf': 'x',
      },
      links: {},
      models: [
        {
          id: 'a/checkpoints',
          parts: [
            'a/checkpoints/model-00001-of-00002.gguf',
            'a/checkpoints/model-00002-of-00002.gguf',
          ],
        },
        {
          id: 'b/checkpoints',
          parts: [
            'b/checkpoints/model-00001-of-00002.gguf',
            'b/checkpoints/model-00002-of-00002.gguf',
          ],
        },
      ],
    },
    {
      name: 'two model folders with config.json of one name each add the folder above it',
      files: {
        'sd/unet/model.safetensors': 'x',
        'sdxl/unet/model.safetensors': 'x',
        'sd/unet/config.json': '{}',
        'sdxl/unet/config.json': '{}',
      },
      links: {},
      models: [
        { id: 'sd/unet', parts: ['sd/unet/model.safetensors'] },
        { id: 'sdxl/unet', parts: ['sdxl/unet/model.safetensors'] },
      ],
    },
    {
      name: 'folders of one name add as many folders above them as they need to differ, and no more',
      files: {
        'a/zipformer/exp/decoder.onnx': 'x',
        'a/zipformer/exp/encoder.onnx': 'x',
        'a/zipformer/exp/joiner.onnx': 'x',
        'b/zipformer/exp/decoder.onnx': 'x',
        'b/zipformer/exp/encoder.onnx': 'x',
        'b/zipformer/exp/joiner.onnx': 'x',
        'c/exp/decoder.onnx': 'x',
        'c/exp/encoder.onnx': 'x',
        'c/exp/joiner.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'a/zipformer/exp',
          parts: [
            'a/zipformer/exp/decoder.onnx',
            'a/zipformer/exp/encoder.onnx',
            'a/zipformer/exp/joiner.onnx',
          ],
        },
        {
          id: 'b/zipformer/exp',
          parts: [
            'b/zipformer/exp/decoder.onnx',
            'b/zipformer/exp/encoder.onnx',
            'b/zipformer/exp/joiner.onnx',
          ],
        },
        {
          id: 'c/exp',
          parts: [
            'c/exp/decoder.onnx',
            'c/exp/encoder.onnx',
            'c/exp/joiner.onnx',
          ],
        },
      ],
    },
    {
      name: 'a shard set and a transducer in folders of one name each add the folder above it',
      files: {
        'a/exp/model-00001-of-00002.gguf': 'x',
        'a/exp/model-00002-of-00002.gguf': 'x',
        'b/exp/decoder.onnx': 'x',
        'b/exp/encoder.onnx': 'x',
        'b/exp/joiner.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'a/exp',
          parts: [
            'a/exp/model-00001-of-00002.gguf',
            'a/exp/model-00002-of-00002.gguf',
          ],
        },
        {
          id: 'b/exp',
          parts: [
            'b/exp/decoder.onnx',
            'b/exp/encoder.onnx',
            'b/exp/joiner.onnx',
          ],
        },
      ],
    },
    {
      name: 'the only model in a folder exp keeps the name of its folder',
      files: {
        'icefall/exp/decoder.onnx': 'x',
        'icefall/exp/encoder.onnx': 'x',
        'icefall/exp/joiner.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'exp',
          parts: [
            'icefall/exp/decoder.onnx',
            'icefall/exp/encoder.onnx',
            'icefall/exp/joiner.onnx',
          ],
        },
      ],
    },
    {
      name: 'transducers in a folder and in its folder exp keep both names',
      files: {
        'a/decoder.onnx': 'x',
        'a/encoder.onnx': 'x',
        'a/joiner.onnx': 'x',
        'a/exp/decoder.onnx': 'x',
        'a/exp/encoder.onnx': 'x',
        'a/exp/joiner.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'a',
          parts: ['a/decoder.onnx', 'a/encoder.onnx', 'a/joiner.onnx'],
        },
        {
          id: 'exp',
          parts: [
            'a/exp/decoder.onnx',
            'a/exp/encoder.onnx',
            'a/exp/joiner.onnx',
          ],
        },
      ],
    },
    {
      name: 'each training of a folder adds the folder above it where another folder has its name',
      files: {
        'a/exp/decoder-epoch-30.onnx': 'x',
        'a/exp/encoder-epoch-30.onnx': 'x',
        'a/exp/joiner-epoch-30.onnx': 'x',
        'a/exp/decoder-epoch-9.onnx': 'x',
        'a/exp/encoder-epoch-9.onnx': 'x',
        'a/exp/joiner-epoch-9.onnx': 'x',
        'b/exp/decoder-epoch-9.onnx': 'x',
        'b/exp/encoder-epoch-9.onnx': 'x',
        'b/exp/joiner-epoch-9.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'a/exp-epoch-30',
          parts: [
            'a/exp/decoder-epoch-30.onnx',
            'a/exp/encoder-epoch-30.onnx',
            'a/exp/joiner-epoch-30.onnx',
          ],
        },
        {
          id: 'a/exp-epoch-9',
          parts: [
            'a/exp/decoder-epoch-9.onnx',
            'a/exp/encoder-epoch-9.onnx',
            'a/exp/joiner-epoch-9.onnx',
          ],
        },
        {
          id: 'b/exp',
          parts: [
            'b/exp/decoder-epoch-9.onnx',
            'b/exp/encoder-epoch-9.onnx',
            'b/exp/joiner-epoch-9.onnx',
          ],
        },
      ],
    },
    {
      name: 'two copies of an org--repo folder each add the folder above it, with the name of the folder as it is on the disk',
      files: {
        'a/org--repo/model.safetensors': 'x',
        'b/org--repo/model.safetensors': 'x',
        'a/org--repo/config.json': '{}',
        'b/org--repo/config.json': '{}',
      },
      links: {},
      models: [
        { id: 'a/org--repo', parts: ['a/org--repo/model.safetensors'] },
        { id: 'b/org--repo', parts: ['b/org--repo/model.safetensors'] },
      ],
    },
    {
      name: 'a folder above that gives the name of a third model adds one more to both',
      files: {
        'a--exp/decoder.onnx': 'x',
        'a--exp/encoder.onnx': 'x',
        'a--exp/joiner.onnx': 'x',
        'a/exp/decoder.onnx': 'x',
        'a/exp/encoder.onnx': 'x',
        'a/exp/joiner.onnx': 'x',
        'b/exp/decoder.onnx': 'x',
        'b/exp/encoder.onnx': 'x',
        'b/exp/joiner.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'Application Support/Dia/a--exp',
          parts: [
            'a--exp/decoder.onnx',
            'a--exp/encoder.onnx',
            'a--exp/joiner.onnx',
          ],
        },
        {
          id: 'Dia/a/exp',
          parts: [
            'a/exp/decoder.onnx',
            'a/exp/encoder.onnx',
            'a/exp/joiner.onnx',
          ],
        },
        {
          id: 'b/exp',
          parts: [
            'b/exp/decoder.onnx',
            'b/exp/encoder.onnx',
            'b/exp/joiner.onnx',
          ],
        },
      ],
    },
    {
      name: 'two shard sets in one folder exp stay two models, each named after its files',
      files: {
        'a/exp/lm-00001-of-00001.gguf': 'x',
        'a/exp/model-00001-of-00002.gguf': 'x',
        'a/exp/model-00002-of-00002.gguf': 'x',
      },
      links: {},
      models: [
        { id: 'lm', parts: ['a/exp/lm-00001-of-00001.gguf'] },
        {
          id: 'model',
          parts: [
            'a/exp/model-00001-of-00002.gguf',
            'a/exp/model-00002-of-00002.gguf',
          ],
        },
      ],
    },
    {
      name: 'the only shard set of an org--repo folder is named org/repo',
      files: {
        'org--repo/model-00001-of-00002.gguf': 'x',
        'org--repo/model-00002-of-00002.gguf': 'x',
      },
      links: {},
      models: [
        {
          id: 'org/repo',
          parts: [
            'org--repo/model-00001-of-00002.gguf',
            'org--repo/model-00002-of-00002.gguf',
          ],
        },
      ],
    },
    {
      name: 'a shard set and a transducer in one folder keep the name of the folder',
      files: {
        'voice/model-00001-of-00002.gguf': 'x',
        'voice/model-00002-of-00002.gguf': 'x',
        'voice/decoder.onnx': 'x',
        'voice/encoder.onnx': 'x',
        'voice/joiner.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'voice',
          parts: [
            'voice/model-00001-of-00002.gguf',
            'voice/model-00002-of-00002.gguf',
          ],
        },
        {
          id: 'voice',
          parts: [
            'voice/decoder.onnx',
            'voice/encoder.onnx',
            'voice/joiner.onnx',
          ],
        },
      ],
    },
    {
      name: 'the external data of a transducer joins it, each file after its graph',
      files: {
        'parakeet/encoder.onnx': 'x',
        'parakeet/encoder.onnx.data': 'x',
        'parakeet/decoder.onnx': 'x',
        'parakeet/joiner.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'parakeet',
          parts: [
            'parakeet/decoder.onnx',
            'parakeet/encoder.onnx',
            'parakeet/encoder.onnx.data',
            'parakeet/joiner.onnx',
          ],
        },
      ],
    },
    {
      name: 'a transducer of .ort files is one model',
      files: {
        'gigaam/encoder.int8.ort': 'x',
        'gigaam/decoder.ort': 'x',
        'gigaam/joiner.ort': 'x',
      },
      links: {},
      models: [
        {
          id: 'gigaam',
          parts: [
            'gigaam/decoder.ort',
            'gigaam/encoder.int8.ort',
            'gigaam/joiner.ort',
          ],
        },
      ],
    },
    {
      name: 'an encoder and a decoder with no joiner stay two models',
      files: { 'voice/encoder.int8.onnx': 'x', 'voice/decoder.int8.onnx': 'x' },
      links: {},
      models: [
        { id: 'decoder.int8', parts: ['voice/decoder.int8.onnx'] },
        { id: 'encoder.int8', parts: ['voice/encoder.int8.onnx'] },
      ],
    },
    {
      name: 'an encoder, a decoder and a joiner of different trainings stay three models',
      files: {
        'voice/encoder-epoch-12-avg-4.onnx': 'x',
        'voice/decoder-epoch-12-avg-4.onnx': 'x',
        'voice/joiner-epoch-99-avg-1.onnx': 'x',
      },
      links: {},
      models: [
        {
          id: 'decoder-epoch-12-avg-4',
          parts: ['voice/decoder-epoch-12-avg-4.onnx'],
        },
        {
          id: 'encoder-epoch-12-avg-4',
          parts: ['voice/encoder-epoch-12-avg-4.onnx'],
        },
        {
          id: 'joiner-epoch-99-avg-1',
          parts: ['voice/joiner-epoch-99-avg-1.onnx'],
        },
      ],
    },
    {
      name: 'an encoder, a decoder and a joiner in different folders stay three models',
      files: {
        'a/encoder.onnx': 'x',
        'b/decoder.onnx': 'x',
        'c/joiner.onnx': 'x',
      },
      links: {},
      models: [
        { id: 'encoder', parts: ['a/encoder.onnx'] },
        { id: 'decoder', parts: ['b/decoder.onnx'] },
        { id: 'joiner', parts: ['c/joiner.onnx'] },
      ],
    },
    {
      name: 'names that only hold the words encoder, decoder and joiner stay three models',
      files: {
        'voice/my-encoder.onnx': 'x',
        'voice/my-decoder.onnx': 'x',
        'voice/my-joiner.onnx': 'x',
      },
      links: {},
      models: [
        { id: 'my-decoder', parts: ['voice/my-decoder.onnx'] },
        { id: 'my-encoder', parts: ['voice/my-encoder.onnx'] },
        { id: 'my-joiner', parts: ['voice/my-joiner.onnx'] },
      ],
    },
    {
      name: 'the encoder and decoders of an Optimum export with no config.json stay a model each',
      files: {
        't5/encoder_model.onnx': 'x',
        't5/decoder_model.onnx': 'x',
        't5/decoder_with_past_model.onnx': 'x',
      },
      links: {},
      models: [
        { id: 'decoder_model', parts: ['t5/decoder_model.onnx'] },
        {
          id: 'decoder_with_past_model',
          parts: ['t5/decoder_with_past_model.onnx'],
        },
        { id: 'encoder_model', parts: ['t5/encoder_model.onnx'] },
      ],
    },
    {
      name: 'a single model.onnx is named after the file',
      files: { 'ctc/model.onnx': 'x' },
      links: {},
      models: [{ id: 'model', parts: ['ctc/model.onnx'] }],
    },
  ],
  ({ name, files, links, models }) =>
    test(`app folders: ${name}`, async (t) => {
      // Arrange
      const dia = 'Library/Application Support/Dia';
      await using home = await new TemporaryFiles().directory('home-', {
        files: Object.fromEntries(
          Object.entries(files).map(([path, body]) => [`${dia}/${path}`, body]),
        ),
      });
      const at = (path: string) => join(home.path, dia, path);
      for (const [path, target] of Object.entries(links))
        await symlink(at(target), at(path));

      // Act
      const findings = await discover(
        new AppFolders({ home: home.path, applications: [] }),
        t.signal,
      );

      // Assert
      assert.deepEqual(
        findings,
        models.map(({ id, parts }) => ({
          kind: 'stored',
          source: 'Dia',
          id,
          claim: 'owner',
          parts: parts.map((path) => ({ path: at(path), role: 'model' })),
        })),
      );
    }),
);

test('an app folder of a wildcard row whose parent refuses its read is a folder-unreadable problem', async (t) => {
  // Arrange
  if (process.getuid?.() === 0) {
    t.skip('root reads a folder of mode 000');
    return;
  }
  await using home = await new TemporaryFiles().directory('home-', {
    files: { '.agent-browser/profiles/work/segmenter.onnx': 'x' },
  });
  const locked = join(home.path, '.agent-browser/profiles');
  await chmod(locked, 0o000);
  try {
    // Act
    const findings = await discover(
      new AppFolders({ home: home.path, applications: [] }),
      t.signal,
    );

    // Assert
    assert.deepEqual(findings, [
      {
        kind: 'folder-unreadable',
        discoverer: 'app-folders',
        path: locked,
        code: 'EACCES',
      },
    ] satisfies Finding[]);
  } finally {
    await chmod(locked, 0o755);
  }
});

test('a Hugging Face revision gives each whisper.cpp ggml-<size>.bin file, in any case, as a model of its own, beside the model of its other files', async (t) => {
  // Arrange
  await using home = await new TemporaryFiles().directory('home-');
  const cacheDir = join(home.path, 'hub');
  const repo = join(cacheDir, 'models--ggerganov--whisper.cpp');
  const at = await snapshot(repo, commits.main, [
    'config.json',
    'ggml-base.bin',
    'GGML-TINY.BIN',
    'ggml-large-v3.bin',
    'pytorch_model.bin',
  ]);
  await mkdir(join(repo, 'refs'), { recursive: true });
  await writeFile(join(repo, 'refs/main'), commits.main);

  // Act
  const findings = await discover(new HuggingFaceCache({ cacheDir }), t.signal);

  // Assert
  const owner = (id: string, ...names: string[]) => ({
    kind: 'stored' as const,
    source: 'Hugging Face',
    id,
    claim: 'owner' as const,
    parts: names.map((name) => ({ path: at(name), role: 'model' as const })),
  });
  assert.deepEqual(findings, [
    owner('ggerganov/whisper.cpp:TINY', 'GGML-TINY.BIN'),
    owner('ggerganov/whisper.cpp:base', 'ggml-base.bin'),
    owner('ggerganov/whisper.cpp:large-v3', 'ggml-large-v3.bin'),
    owner('ggerganov/whisper.cpp', 'config.json', 'pytorch_model.bin'),
  ]);
});

test('app folders give each folder of ~/Models as an owner model of the app it names, and each model file directly in ~/Models as an owner model of Models', async (t) => {
  // Arrange
  await using home = await new TemporaryFiles().directory('home-', {
    files: {
      'Models/Voice/whisper.gguf': 'x',
      'Models/Voice/notes.txt': 'x',
      'Models/loose.gguf': 'x',
      'Models/notes.txt': 'x',
    },
  });

  // Act
  const findings = await discover(
    new AppFolders({ home: home.path, applications: [] }),
    t.signal,
  );

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'stored',
      source: 'Voice',
      id: 'whisper',
      claim: 'owner',
      parts: [
        { path: join(home.path, 'Models/Voice/whisper.gguf'), role: 'model' },
      ],
    },
    {
      kind: 'stored',
      source: 'Models',
      id: 'loose',
      claim: 'owner',
      parts: [{ path: join(home.path, 'Models/loose.gguf'), role: 'model' }],
    },
  ] satisfies Finding[]);
});

test('a folder of ~/Models that a named row of the table also reaches keeps the app of the named row', async (t) => {
  // Arrange
  await using home = await new TemporaryFiles().directory('home-', {
    files: { 'Library/Application Support/Codex/whisper.gguf': 'x' },
  });
  const named = join(home.path, 'Library/Application Support/Codex');
  await mkdir(join(home.path, 'Models'));
  await symlink(named, join(home.path, 'Models/Speech'));

  // Act
  const findings = await discover(
    new AppFolders({ home: home.path, applications: [] }),
    t.signal,
  );

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'stored',
      source: 'Codex',
      id: 'whisper',
      claim: 'owner',
      parts: [{ path: join(named, 'whisper.gguf'), role: 'model' }],
    },
  ] satisfies Finding[]);
});
