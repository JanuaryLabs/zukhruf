import assert from 'node:assert/strict';
import {
  type FileHandle,
  chmod,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  type DirEntry,
  DirFileSystem,
  FileNotFoundError,
  type FileSystem,
  TemporaryFiles,
} from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  BeirLayout,
  type Corpus,
  HfDatasetLayout,
  JsonQrelsLayout,
  MemoryCorpus,
  RefusedDataError,
  Topics,
} from './index.ts';

// A folder as a file system that keeps each handle that it gives and each
// error that an open rejects with, so a test can see whether the layout
// closed them and passed the error on.
class WatchedFileSystem implements FileSystem {
  readonly handles: FileHandle[] = [];
  readonly failures: unknown[] = [];
  readonly #folder: DirFileSystem;

  constructor(root: string) {
    this.#folder = new DirFileSystem(root);
  }

  async open(name: string): Promise<FileHandle> {
    try {
      const handle = await this.#folder.open(name);
      this.handles.push(handle);
      return handle;
    } catch (error) {
      this.failures.push(error);
      throw error;
    }
  }

  readDir(name: string): Promise<readonly DirEntry[]> {
    return this.#folder.readDir(name);
  }

  snapshot(): Promise<string> {
    return this.#folder.snapshot();
  }
}

void test.each(
  [
    {
      layout: new BeirLayout({ split: 'dev' }),
      json: '{"format":"beir","split":"dev"}',
    },
    { layout: new JsonQrelsLayout(), json: '{"format":"json"}' },
  ],
  ({ layout, json }) =>
    test(`JSON.stringify of a layout gives its description ${json}`, () => {
      // Act
      const described = JSON.stringify(layout);

      // Assert
      assert.equal(described, json);
    }),
);

void test.each(
  [
    {
      name: 'beirLayout',
      layout: new BeirLayout({ split: 'test' }),
      qrels: { 'qrels/test.tsv': 'h\nq1\td1\t1\n' },
    },
    {
      name: 'jsonQrelsLayout',
      layout: new JsonQrelsLayout(),
      qrels: { 'qrels.json': '{"q1": {"d1": 1}}' },
    },
  ],
  ({ name, layout, qrels }) =>
    test(`${name}.read closes each file that it opened once it has read them`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('closed-', {
        files: {
          'corpus.jsonl': '{"_id": "d1", "text": "x"}\n',
          'queries.jsonl': '{"_id": "q1", "text": "one"}\n',
          ...qrels,
        },
      });
      const fileSystem = new WatchedFileSystem(folder.path);

      // Act
      await layout.read(fileSystem);

      // Assert
      assert.equal(fileSystem.handles.length, 3);
      assert.deepEqual(
        fileSystem.handles.map(({ fd }) => fd),
        [-1, -1, -1],
      );
    }),
);

void test.each(
  [
    {
      name: 'beirLayout',
      layout: new BeirLayout({ split: 'dev' }),
      qrels: { 'qrels/dev.tsv': 'h\nq1\td1\t1\n' },
    },
    {
      name: 'jsonQrelsLayout',
      layout: new JsonQrelsLayout(),
      qrels: { 'qrels.json': '{"q1": {"d1": 1}}' },
    },
  ],
  ({ name, layout, qrels }) =>
    test(`${name}.read closes the files that the other opens gave when queries.jsonl is missing, and rejects with the FileNotFoundError of the file system`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('missing-', {
        files: { 'corpus.jsonl': '{"_id": "d1", "text": "x"}\n', ...qrels },
      });
      const fileSystem = new WatchedFileSystem(folder.path);

      // Act
      const read = layout.read(fileSystem);

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.equal(error, fileSystem.failures[0]);
        return true;
      });
      assert.equal(fileSystem.handles.length, 2);
      assert.deepEqual(
        fileSystem.handles.map(({ fd }) => fd),
        [-1, -1],
      );
    }),
);

void test.each(
  [
    { layout: new BeirLayout({ split: 'dev' }), missing: 'qrels/dev.tsv' },
    { layout: new JsonQrelsLayout(), missing: 'qrels.json' },
  ],
  ({ layout, missing }) =>
    test(`read of a folder with no ${missing} rejects with the FileNotFoundError that names it`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('missing-', {
        files: {
          'corpus.jsonl': '{"_id": "d1", "text": "x"}\n',
          'queries.jsonl': '{"_id": "q1", "text": "one"}\n',
          'qrels/test.tsv': 'h\nq1\td1\t1\n',
        },
      });

      // Act
      const read = layout.read(new DirFileSystem(folder.path));

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof FileNotFoundError);
        assert.equal(error.path, missing);
        assert.equal(error.root, folder.path);
        return true;
      });
    }),
);

void test.each(
  [
    { name: 'beirLayout', layout: new BeirLayout({ split: 'test' }) },
    { name: 'jsonQrelsLayout', layout: new JsonQrelsLayout() },
  ],
  ({ name, layout }) =>
    test(`${name}.readTopics of a folder with no qrels file gives the corpus and every query in the order of queries.jsonl, and closes the two files it opened`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('topics-', {
        files: {
          'corpus.jsonl': '{"_id": "d1", "text": "x"}\n',
          'queries.jsonl':
            '{"_id": "q2", "text": "two"}\n{"_id": 1, "text": "one"}\n',
        },
      });
      const fileSystem = new WatchedFileSystem(folder.path);

      // Act
      const topics = await layout.readTopics(fileSystem);

      // Assert
      assert.deepEqual(
        fileSystem.handles.map(({ fd }) => fd),
        [-1, -1],
      );
      assert.deepEqual(
        {
          corpus: await Array.fromAsync(topics.corpus),
          queries: topics.queries,
        },
        {
          corpus: [['d1', { title: undefined, text: 'x' }]],
          queries: new Map([
            ['q2', 'two'],
            ['1', 'one'],
          ]),
        },
      );
    }),
);

void test.each(
  [
    { name: 'beirLayout', layout: new BeirLayout({ split: 'test' }) },
    { name: 'jsonQrelsLayout', layout: new JsonQrelsLayout() },
  ],
  ({ name, layout }) =>
    test(`${name}.write of topics with no qrels writes corpus.jsonl and queries.jsonl, which readTopics reads back with every query, and no qrels file`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('topics-');
      const topics = new Topics({
        corpus: new MemoryCorpus(
          new Map([
            ['d1', { title: 'One', text: 'x' }],
            ['d2', { title: undefined, text: 'y' }],
          ]),
        ),
        queries: new Map([
          ['q2', 'two'],
          ['q1', 'one'],
        ]),
        ignoreIdenticalIds: false,
      });

      // Act
      await layout.write(topics, folder.path);

      // Assert
      const read = await layout.readTopics(new DirFileSystem(folder.path));
      assert.deepEqual(
        {
          corpus: await Array.fromAsync(read.corpus),
          queries: read.queries,
        },
        {
          corpus: await Array.fromAsync(topics.corpus),
          queries: topics.queries,
        },
      );
      assert.deepEqual(
        (await readdir(folder.path, { recursive: true })).toSorted(),
        ['corpus.jsonl', 'queries.jsonl'],
      );
    }),
);

// Topics whose corpus fails after its first document, as the stream of a host
// can. The document is longer than the buffer of a write stream, so the draft
// is open when `before` runs.
const failingTopics = (before: () => Promise<void>) => {
  const document = { title: 'One', text: 'x'.repeat(200_000) };
  const corpus: Corpus = {
    size: 2,
    has: (id) => ['d1', 'd2'].includes(id),
    get: () => Promise.resolve(document),
    async *[Symbol.asyncIterator]() {
      yield ['d1', document];
      await before();
      throw new TypeError('the host failed');
    },
  };
  return new Topics({
    corpus,
    queries: new Map([['q1', 'one']]),
    ignoreIdenticalIds: false,
  });
};

void test.each(
  [
    { name: 'beirLayout', layout: new BeirLayout({ split: 'test' }) },
    { name: 'jsonQrelsLayout', layout: new JsonQrelsLayout() },
  ].flatMap((each) => [
    {
      ...each,
      case: 'removes each folder that it made',
      made: [],
      lands: undefined,
      left: [],
    },
    {
      ...each,
      case: 'keeps a folder that was there before, with nothing in it',
      made: ['new', 'new/set'],
      lands: undefined,
      left: ['new', 'new/set'],
    },
    {
      ...each,
      case: 'keeps a folder with a file that it did not write',
      made: [],
      lands: 'new/set/other.txt',
      left: ['new', 'new/set', 'new/set/other.txt'],
    },
  ]),
  ({ name, layout, case: what, made, lands, left }) =>
    test(`${name}.write of a corpus that fails rejects with the error of the corpus and ${what}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('failed-');
      for (const folder of made) await mkdir(join(root.path, folder));
      const topics = failingTopics(async () => {
        if (lands !== undefined) await writeFile(join(root.path, lands), 'x');
      });

      // Act
      const failed = layout.write(topics, join(root.path, 'new', 'set'));

      // Assert
      await assert.rejects(failed, new TypeError('the host failed'));
      assert.deepEqual(
        (await readdir(root.path, { recursive: true })).toSorted(),
        left,
      );
    }),
);

void test('get of the corpus of a corpus.jsonl whose line is no JSON after the read rejects with a cause that names the byte of the line', async () => {
  // Arrange
  const first = '{"_id": "d1", "text": "first"}\n';
  await using folder = await new TemporaryFiles().directory('damaged-', {
    files: {
      'corpus.jsonl': `${first}{"_id": "d2", "text": "second"}\n`,
      'queries.jsonl': '{"_id": "q1", "text": "one"}\n',
    },
  });
  const { corpus } = await new BeirLayout({ split: 'test' }).readTopics(
    new DirFileSystem(folder.path),
  );
  await writeFile(join(folder.path, 'corpus.jsonl'), `${first}not json\n`);

  // Act
  const get = corpus.get('d2');

  // Assert
  await assert.rejects(get, (error: unknown) => {
    assert.ok(Error.isError(error));
    assert.ok(error.cause instanceof RefusedDataError);
    assert.equal(
      error.cause.message,
      'corpus.jsonl: line at byte 31: not JSON: "not json"',
    );
    return true;
  });
});

void test('beirLayout.write streams the corpus into a draft beside corpus.jsonl', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('draft-');
  const seen: string[] = [];
  const topics = failingTopics(async () => {
    seen.push(...(await readdir(folder.path)));
  });

  // Act
  const failed = new BeirLayout({ split: 'test' }).write(topics, folder.path);

  // Assert
  await assert.rejects(failed, new TypeError('the host failed'));
  assert.equal(seen.length, 1);
  assert.match(seen.join('\n'), /^corpus\.jsonl\.[\da-f-]{36}\.tmp$/);
});

void test(
  'beirLayout.write rejects with EISDIR when a folder with a file in it is at queries.jsonl: the folder stays, corpus.jsonl is already the new one, and no draft is left',
  {
    skip:
      process.platform === 'win32'
        ? 'Windows refuses a rename over a folder with another code'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('blocked-', {
      files: { 'corpus.jsonl': 'old\n', 'queries.jsonl/kept.txt': 'x' },
    });
    const topics = new Topics({
      corpus: new MemoryCorpus(
        new Map([['d1', { title: 'One', text: 'new' }]]),
      ),
      queries: new Map([['q1', 'one']]),
      ignoreIdenticalIds: false,
    });

    // Act
    const failed = new BeirLayout({ split: 'test' }).write(topics, folder.path);

    // Assert
    await assert.rejects(failed, {
      code: 'EISDIR',
      syscall: 'rename',
      dest: join(folder.path, 'queries.jsonl'),
    });
    assert.deepEqual(
      (await readdir(folder.path, { recursive: true })).toSorted(),
      ['corpus.jsonl', 'queries.jsonl', 'queries.jsonl/kept.txt'],
    );
    assert.equal(
      await readFile(join(folder.path, 'corpus.jsonl'), 'utf8'),
      '{"_id":"d1","title":"One","text":"new"}\n',
    );
  },
);

void test.each(
  [
    { name: 'beirLayout', layout: new BeirLayout({ split: 'test' }) },
    { name: 'jsonQrelsLayout', layout: new JsonQrelsLayout() },
    { name: 'hfDatasetLayout', layout: new HfDatasetLayout({ split: 'test' }) },
  ].flatMap((each) => [
    {
      ...each,
      case: 'another process removed',
      lose: (folder: string) => rm(folder, { recursive: true }),
    },
    {
      ...each,
      case: 'lies in one that became read-only',
      lose: (folder: string) => chmod(dirname(folder), 0o500),
    },
  ]),
  ({ name, layout, case: what, lose }) =>
    test(
      `${name}.write of a corpus that fails rejects with the error of the corpus when the new folder ${what}`,
      {
        skip:
          process.platform === 'win32' || process.getuid?.() === 0
            ? 'Windows removes no open file, and chmod stops neither it nor root'
            : false,
      },
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory('failed-');
        const folder = join(root.path, 'new');
        try {
          // Act
          const failed = layout.write(
            failingTopics(() => lose(folder)),
            folder,
          );

          // Assert
          await assert.rejects(failed, new TypeError('the host failed'));
        } finally {
          await chmod(root.path, 0o700);
        }
      },
    ),
);
