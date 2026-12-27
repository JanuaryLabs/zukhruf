import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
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
      message: '.huggingface.yaml: the configs are a list, not 1',
    },
  );
});

void test('the card of a folder names .huggingface.yaml as the file of its configs when that file has the key, and README.md when it has not', async () => {
  await using directory = await new TemporaryFiles().directory('dataset-', {
    files: {
      'replaced/README.md': '---\nconfigs:\n- config_name: default\n---\n',
      'replaced/.huggingface.yaml': 'configs:\n- config_name: corpus\n',
      'kept/README.md': '---\nconfigs:\n- config_name: default\n---\n',
      'kept/.huggingface.yaml': 'license: mit\n',
      'bare/a.csv': 'a\n',
    },
  });

  const files = await Promise.all(
    ['replaced', 'kept', 'bare'].map(async (folder) => {
      const { card } = await new DatasetRepository(
        new DirFileSystem(join(directory.path, folder)),
      ).resolve();
      return card.configsFile;
    }),
  );

  assert.deepEqual(files, ['.huggingface.yaml', 'README.md', 'README.md']);
});

void test('a README.md that is there and cannot be read rejects, and is not a missing card', async () => {
  await using directory = await new TemporaryFiles().directory('dataset-');
  await mkdir(join(directory.path, 'README.md'));

  await assert.rejects(
    new DatasetRepository(new DirFileSystem(directory.path)).resolve(),
    { code: 'EISDIR' },
  );
});

void test('a folder with the name of a data file is no data file, and the files in it are listed', async () => {
  await using directory = await new TemporaryFiles().directory('dataset-', {
    files: { 'test.csv': 'a\n', 'train.csv/notes.txt': 'x\n' },
  });
  const repository = new DatasetRepository(new DirFileSystem(directory.path));

  const actual = await shown(() => repository.resolve());

  const expected = await shown(() =>
    DatasetCard.parse('README.md', '').resolve([
      'test.csv',
      'train.csv/notes.txt',
    ]),
  );
  assert.deepEqual(actual, expected);
});

void test(
  'a link to a folder outside the dataset gives no file of that folder',
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows'
        : false,
  },
  async () => {
    await using directory = await new TemporaryFiles().directory('dataset-', {
      files: { 'dataset/test.csv': 'a\n', 'outside/train.csv': 'a\n' },
    });
    const dataset = join(directory.path, 'dataset');
    await symlink('../outside', join(dataset, 'data'));
    const repository = new DatasetRepository(new DirFileSystem(dataset));

    const actual = await shown(() => repository.resolve());

    const expected = await shown(() =>
      DatasetCard.parse('README.md', '').resolve(['test.csv']),
    );
    assert.deepEqual(actual, expected);
  },
);

void test(
  'a link to a file is a data file, as in a snapshot of the Hugging Face cache',
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows'
        : false,
  },
  async () => {
    await using directory = await new TemporaryFiles().directory('dataset-', {
      files: { 'dataset/README.md': '', 'blobs/1': 'a\n' },
    });
    const dataset = join(directory.path, 'dataset');
    await symlink('../blobs/1', join(dataset, 'test.csv'));
    const repository = new DatasetRepository(new DirFileSystem(dataset));

    const actual = await shown(() => repository.resolve());

    const expected = await shown(() =>
      DatasetCard.parse('README.md', '').resolve(['README.md', 'test.csv']),
    );
    assert.deepEqual(actual, expected);
  },
);
