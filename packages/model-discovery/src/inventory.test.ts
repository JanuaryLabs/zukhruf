import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  type Inventory,
  type Problem,
  type Runs,
  type Served,
  inventory,
} from './index.ts';

function served(runs: Runs): Served {
  return {
    kind: 'served',
    source: 'llama.cpp',
    origin: 'http://127.0.0.1:9931',
    name: 'speech',
    status: 'loaded',
    runs,
  };
}

/** An inventory with a GGUF file, a file of another format and the `problems`. */
function listed(problems: readonly Problem[]): Inventory {
  return {
    models: [
      {
        names: [
          { source: 'Ollama', id: 'llama3.2:latest', claim: 'owner' },
          { source: 'disk walk', id: 'llama', claim: 'loose' },
        ],
        files: [
          {
            path: '/models/llama.gguf',
            realPath: '/disk/llama.gguf',
            role: 'model',
            format: 'gguf',
            bytes: 12,
            architecture: 'llama',
            quantization: 'Q4_K_M',
            name: 'Llama',
          },
          {
            path: '/models/plain.gguf',
            realPath: '/models/plain.gguf',
            role: 'projector',
            format: 'gguf',
            bytes: 3,
            architecture: 'clip',
          },
          {
            path: '/models/voice.onnx',
            realPath: '/models/voice.onnx',
            role: 'vocoder',
            format: 'onnx',
            bytes: 5,
          },
        ],
        bytes: 20,
        servedBy: [
          served({ kind: 'file', path: '/models/llama.gguf' }),
          served({ kind: 'folder', path: '/models' }),
          served({ kind: 'stored', source: 'Ollama', id: 'llama3.2:latest' }),
        ],
      },
    ],
    unattached: [served({ kind: 'unknown' })],
    problems,
  };
}

/** One of every kind, `file-unreadable` from a discoverer and from the inventory. */
const problems: readonly Problem[] = [
  {
    kind: 'folder-blocked',
    discoverer: 'disk-walk',
    path: '/mnt/nas',
    seconds: 15,
  },
  {
    kind: 'folder-unreadable',
    discoverer: 'disk-walk',
    path: '/root',
    code: 'EACCES',
  },
  {
    kind: 'file-unreadable',
    discoverer: 'spotlight',
    path: '/models/a.gguf',
    code: 'EPERM',
  },
  {
    kind: 'folder-protected',
    discoverer: 'disk-walk',
    path: '/Users/a/Documents',
    remedy: 'Give Terminal Full Disk Access.',
  },
  {
    kind: 'spotlight-off',
    discoverer: 'spotlight',
    volume: '/System/Volumes/Data',
  },
  {
    kind: 'server-unreachable',
    discoverer: 'ollama',
    origin: 'http://127.0.0.1:11434',
    code: 'ECONNREFUSED',
  },
  { kind: 'file-unreadable', path: '/models/b.gguf', code: 'EDEADLK' },
  { kind: 'gguf-unparsed', path: '/models/c.gguf', message: 'not a GGUF file' },
  {
    kind: 'runs-unresolved',
    served: served({ kind: 'file', path: '/models/gone.gguf' }),
  },
];

test('an inventory with every kind of problem reads back from its JSON to the same JSON', () => {
  // Arrange
  const json = JSON.stringify(listed(problems));

  // Act
  const read = inventory.parse(JSON.parse(json));

  // Assert
  assert.deepEqual(read, listed(problems));
  assert.equal(JSON.stringify(read), json);
});

const secret = 'a line of the other machine';

void test.each<{ fault: string; value: unknown; path: PropertyKey[] }>(
  [
    { fault: 'a string', value: secret, path: [] },
    { fault: 'null', value: null, path: [] },
    {
      fault: 'no models',
      value: { unattached: [], problems: [] },
      path: ['models'],
    },
    {
      fault: 'a model with no name',
      value: {
        models: [{ ...listed([]).models[0], names: [] }],
        unattached: [],
        problems: [],
      },
      path: ['models', 0, 'names', 0],
    },
    {
      fault: 'an unknown format',
      value: {
        models: [{ ...listed([]).models[0], files: [{ format: secret }] }],
        unattached: [],
        problems: [],
      },
      path: ['models', 0, 'files', 0, 'format'],
    },
    {
      fault: 'an unknown status',
      value: {
        ...listed([]),
        unattached: [{ ...served({ kind: 'unknown' }), status: secret }],
      },
      path: ['unattached', 0, 'status'],
    },
    {
      fault: 'a kind of problem that this release does not know',
      value: { ...listed([]), problems: [{ kind: secret }] },
      path: ['problems', 0, 'kind'],
    },
    {
      fault: 'an unknown code of a file problem',
      value: {
        ...listed([]),
        problems: [{ kind: 'file-unreadable', path: secret, code: secret }],
      },
      path: ['problems', 0, 'code'],
    },
    {
      fault: 'a file problem whose discoverer is no string',
      value: {
        ...listed([]),
        problems: [
          {
            kind: 'file-unreadable',
            discoverer: [secret],
            path: secret,
            code: 'EPERM',
          },
        ],
      },
      path: ['problems', 0, 'discoverer'],
    },
  ],
  ({ fault, value, path }) =>
    test(`${fault} is refused with the path of the fault and no value`, () => {
      // Act
      const { error } = inventory.safeParse(value);

      // Assert
      assert.deepEqual(
        error?.issues.map((issue) => issue.path),
        [path],
      );
      assert.ok(!error.message.includes(secret));
    }),
);

test('a key that this release does not know is dropped, at the top and in a problem', () => {
  // Arrange
  const [first] = problems;
  const later = {
    ...listed([]),
    problems: [{ ...first, since: '2027-01-01' }],
    volumes: ['/'],
  };

  // Act
  const read = inventory.parse(later);

  // Assert
  assert.deepEqual(read, { ...listed([]), problems: [first] });
});
