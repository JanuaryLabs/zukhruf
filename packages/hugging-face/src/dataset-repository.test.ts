import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DirFileSystem,
  FileNotFoundError,
  type FileSystem,
  TemporaryFiles,
} from '@zukhruf/fs';

import {
  DatasetCard,
  type DatasetFiles,
  DatasetRepository,
  RefusedCardError,
} from './index.ts';

const cases = fileURLToPath(new URL('./testing/cases/', import.meta.url));

/** The answer of `card.resolve` for the paths of a case folder. */
function resolvePaths(name: string): DatasetFiles {
  const folder = join(cases, name);
  const paths = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)));
  const [readme = '', yaml = '{}'] = ['README.md', '.huggingface.yaml'].map(
    (file) =>
      paths.includes(file)
        ? readFileSync(join(folder, file), 'utf8')
        : undefined,
  );
  return DatasetCard.parse('README.md', readme)
    .replacedBy('.huggingface.yaml', yaml)
    .resolve(paths);
}

/** What a caller sees of the answer, with the splits as entries, whose order counts. */
async function shown(answer: () => DatasetFiles | Promise<DatasetFiles>) {
  try {
    const { card, configs, problems, undeclared } = await answer();
    return {
      card: card.toString(),
      configs: configs.map((config) =>
        config.kind === 'resolved'
          ? { name: config.name, splits: [...config.splits] }
          : config,
      ),
      problems,
      undeclared,
    };
  } catch (error) {
    if (error instanceof RefusedCardError) return { refused: error.message };
    throw error;
  }
}

void test('the folder of each recorded case gives the answer of card.resolve for its paths', async () => {
  const names = readdirSync(cases, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name);

  const actual = await Promise.all(
    names.map(async (name) => {
      const repository = new DatasetRepository(
        new DirFileSystem(join(cases, name)),
      );
      return [name, await shown(() => repository.resolve())];
    }),
  );

  const expected = await Promise.all(
    names.map(async (name) => [name, await shown(() => resolvePaths(name))]),
  );
  assert.equal(actual.length, 138);
  assert.deepEqual(actual, expected);
});

void test('a folder that cannot be listed rejects with the error of its file system', async () => {
  const error = new Error('the listing failed');
  const directory = new DirFileSystem(join(cases, 'glob-star'));
  // A folder on the disk that this process cannot list is one that root can.
  const unlisted: FileSystem = {
    open: (name) => directory.open(name),
    readDir: (name) =>
      name === 'd' ? Promise.reject(error) : directory.readDir(name),
    snapshot: () => directory.snapshot(),
  };

  await assert.rejects(
    new DatasetRepository(unlisted).resolve(),
    (thrown) => thrown === error,
  );
});

void test('a root that is not there rejects with the error of its file system, and is no dataset with no card', async () => {
  const missing = new DirFileSystem(join(cases, 'no-such-case'));

  await assert.rejects(
    new DatasetRepository(missing).resolve(),
    (thrown) => thrown instanceof FileNotFoundError,
  );
});

void test('a refused .huggingface.yaml rejects with a RefusedCardError that names it, and not README.md', async () => {
  await using directory = await new TemporaryFiles().directory('dataset-');
  await writeFile(join(directory.path, '.huggingface.yaml'), 'configs: 1\n');

  await assert.rejects(
    new DatasetRepository(new DirFileSystem(directory.path)).resolve(),
    {
      name: 'RefusedCardError',
      message: 'The configs of .huggingface.yaml are a list, not 1',
    },
  );
});

void test('a README.md that is there and cannot be read rejects, and is not a missing card', async () => {
  await using directory = await new TemporaryFiles().directory('dataset-');
  await mkdir(join(directory.path, 'README.md'));

  await assert.rejects(
    new DatasetRepository(new DirFileSystem(directory.path)).resolve(),
    { code: 'EISDIR' },
  );
});
