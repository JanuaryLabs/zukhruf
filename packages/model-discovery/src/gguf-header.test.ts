import assert from 'node:assert/strict';
import { join } from 'node:path';

import { GGUFValueType, serializeGgufMetadata } from '@huggingface/gguf';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { ModelInventory, inventory } from './index.ts';

test('a gguf file whose file type is a string has no quantization, and the schema accepts its inventory', async () => {
  // Arrange
  const header = serializeGgufMetadata({
    version: { value: 3, type: GGUFValueType.UINT32 },
    tensor_count: { value: 0n, type: GGUFValueType.UINT64 },
    kv_count: { value: 2n, type: GGUFValueType.UINT64 },
    'general.architecture': { value: 'llama', type: GGUFValueType.STRING },
    'general.file_type': { value: 'Q4_K_M', type: GGUFValueType.STRING },
  });
  await using folder = await new TemporaryFiles().directory('models-', {
    files: { 'model.gguf': header },
  });
  const path = join(folder.path, 'model.gguf');
  const discovered = new ModelInventory([
    {
      name: 'disk-walk',
      async *discover() {
        yield {
          kind: 'stored',
          source: 'disk walk',
          id: 'model',
          claim: 'loose',
          parts: [{ path, role: 'model' }],
        };
      },
    },
  ]);

  // Act
  const listed = await discovered.list(new AbortController().signal);

  // Assert
  assert.deepEqual(listed.models[0]?.files[0], {
    path,
    realPath: path,
    role: 'model',
    format: 'gguf',
    architecture: 'llama',
    bytes: header.byteLength,
  });
  assert.equal(inventory.safeParse(listed).success, true);
});
