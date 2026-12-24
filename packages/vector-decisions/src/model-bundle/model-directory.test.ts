import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { modelDirectory } from '../index.ts';
import { rejection } from '../testing/rejection.ts';

function sha256(content: string): string {
  return hash('sha256', content);
}

// The manifest as Venn's publish script writes it (scripts/publish_head.py).
function manifest(digests: Readonly<Record<string, string>>): string {
  return `${JSON.stringify({ sha256: digests }, null, 2)}\n`;
}

test('a file whose bytes differ from its digest is refused', async () => {
  await using directory = await new TemporaryFiles().directory(
    'vector-decisions-',
    {
      files: {
        'config.json': '{}',
        'universal.safetensors': 'changed',
        'manifest.json': manifest({
          'config.json': sha256('{}'),
          'universal.safetensors': sha256('original'),
        }),
      },
    },
  );

  await assert.rejects(modelDirectory(directory.path), {
    name: 'InvalidModelArtifactError',
    message:
      /universal\.safetensors does not match its SHA-256 in manifest\.json/,
  });
});

test('a name that leads out of the folder is refused, though its digest matches', async () => {
  await using root = await new TemporaryFiles().directory('vector-decisions-', {
    files: {
      'outside.json': 'outside',
      'head/sub/inner.json': 'inner',
      'head/config.json': '{}',
    },
  });
  const head = join(root.path, 'head');
  const names = {
    '../outside.json': sha256('outside'),
    'sub/inner.json': sha256('inner'),
    'sub/../config.json': sha256('{}'),
    '': sha256(''),
    [join(root.path, 'outside.json')]: sha256('outside'),
    '.': sha256(''),
    '..': sha256(''),
  };

  const errors = await Array.fromAsync(
    Object.entries(names),
    async ([name, digest]) => {
      await writeFile(
        join(head, 'manifest.json'),
        manifest({ [name]: digest }),
      );
      const error = await rejection(modelDirectory(head));
      return {
        file: name,
        name: error.name,
        refused: /is not a file of the model directory/.test(error.message),
      };
    },
  );

  assert.deepEqual(
    errors,
    Object.keys(names).map((file) => ({
      file,
      name: 'InvalidModelArtifactError',
      refused: true,
    })),
  );
});

test('a folder with no manifest.json is refused', async () => {
  await using directory = await new TemporaryFiles().directory(
    'vector-decisions-',
    { files: { 'config.json': '{}' } },
  );

  await assert.rejects(modelDirectory(directory.path), { code: 'ENOENT' });
});

test('a file that the manifest lists and the folder lacks is refused', async () => {
  await using directory = await new TemporaryFiles().directory(
    'vector-decisions-',
    {
      files: {
        'config.json': '{}',
        'manifest.json': manifest({
          'config.json': sha256('{}'),
          'universal.safetensors': sha256('weights'),
        }),
      },
    },
  );

  await assert.rejects(modelDirectory(directory.path), { code: 'ENOENT' });
});

test('a manifest that is not JSON or has no SHA-256 map is refused', async () => {
  await using directory = await new TemporaryFiles().directory(
    'vector-decisions-',
    { files: { 'config.json': '{}' } },
  );
  // A flat map of file names to digests, with no sha256 key, is not a
  // manifest, though its file matches.
  const broken = [
    JSON.stringify({ 'config.json': sha256('{}') }),
    '{"sha256": {"config.json": ',
    '{"files": {"config.json": "abc"}}',
    '{"sha256": {"config.json": 7}}',
    '{"sha256": []}',
    '{"sha256": null}',
    'null',
  ];

  const errors = await Array.fromAsync(broken, async (text) => {
    await writeFile(join(directory.path, 'manifest.json'), text);
    const error = await rejection(modelDirectory(directory.path));
    return {
      text,
      name: error.name,
      refused:
        /manifest\.json is not \{ sha256: \{ <file>: <digest> \} \}/.test(
          error.message,
        ),
    };
  });

  assert.deepEqual(
    errors,
    broken.map((text) => ({
      text,
      name: 'InvalidModelArtifactError',
      refused: true,
    })),
  );
});

test('a folder whose files match gives the folder, links into blobs too', async () => {
  await using directory = await new TemporaryFiles().directory(
    'vector-decisions-',
    {
      files: {
        'blobs/abc123': 'weights',
        'snapshot/config.json': '{}',
        'snapshot/manifest.json': manifest({
          'config.json': sha256('{}'),
          'universal.safetensors': sha256('weights'),
        }),
      },
    },
  );
  const head = join(directory.path, 'snapshot');
  // The Hub cache links a file to its blob by a relative path; the files of
  // a temporary directory hold no symbolic link.
  await symlink('../blobs/abc123', join(head, 'universal.safetensors'));

  assert.equal(await modelDirectory(head), head);
});
