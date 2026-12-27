import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type FileHandle, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { gzipSync, zstdCompressSync } from 'node:zlib';

import {
  type ColumnMetaData,
  type FileMetaData,
  type RowGroup,
  parquetMetadata,
} from 'hyparquet';
import {
  ByteWriter,
  type ColumnSource,
  parquetWriteBuffer,
} from 'hyparquet-writer';
import { writeMetadata } from 'hyparquet-writer/src/metadata.js';

import {
  type DirEntry,
  DirFileSystem,
  type FileSystem,
  TemporaryFiles,
} from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  HfDatasetLayout,
  JsonQrels,
  type QueryFormat,
  RefusedDataError,
  Topics,
} from './index.ts';

// A folder as a file system that keeps the name of each folder it lists, so
// a test can see how often a read lists a folder.
class ListedFileSystem implements FileSystem {
  readonly listed: string[] = [];
  readonly #folder: DirFileSystem;

  constructor(root: string) {
    this.#folder = new DirFileSystem(root);
  }

  open(name: string): Promise<FileHandle> {
    return this.#folder.open(name);
  }

  readDir(name: string): Promise<readonly DirEntry[]> {
    this.listed.push(name);
    return this.#folder.readDir(name);
  }

  snapshot(): Promise<string> {
    return this.#folder.snapshot();
  }
}

// A folder as a file system whose files give at most 7 bytes for one read, as
// read(2) may give fewer bytes than it was asked for. Linux does so from 2 GiB
// less 4 KiB, which no test here has the memory for.
class ShortReadFileSystem implements FileSystem {
  readonly #folder: DirFileSystem;

  constructor(root: string) {
    this.#folder = new DirFileSystem(root);
  }

  async open(name: string): Promise<FileHandle> {
    const handle = await this.#folder.open(name);
    const read = handle.read.bind(handle);
    return Object.defineProperty(handle, 'read', {
      value: (
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number,
      ) => read(buffer, offset, Math.min(length, 7), position),
    });
  }

  readDir(name: string): Promise<readonly DirEntry[]> {
    return this.#folder.readDir(name);
  }

  snapshot(): Promise<string> {
    return this.#folder.snapshot();
  }
}

// A parquet file of the columns, as push_to_hub writes a shard, in row
// groups of `rowGroupSize` rows.
const parquet = (columns: ColumnSource[], rowGroupSize = 2) =>
  new Uint8Array(parquetWriteBuffer({ columnData: columns, rowGroupSize }));

const strings = (name: string, data: readonly (string | null)[]) => ({
  name,
  data: [...data],
  type: 'STRING' as const,
});

// mteb/MSMARCO_test_top_250_only_w_correct-v2 at 94fbe7a4: each config names
// its split by a glob of the shards that push_to_hub writes.
const CARD = `---
configs:
- config_name: corpus
  data_files:
  - split: test
    path: corpus/test-*
- config_name: default
  data_files:
  - split: test
    path: data/test-*
- config_name: queries
  data_files:
  - split: test
    path: queries/test-*
---
`;

const TOPIC_SHARDS = {
  'README.md': CARD,
  'corpus/test-00000-of-00002.parquet': parquet([
    strings('_id', ['d1', 'd2', 'd3']),
    strings('title', ['One', null, 'Three']),
    strings('text', ['first', 'second', 'third']),
  ]),
  'corpus/test-00001-of-00002.parquet': parquet([
    strings('_id', ['d4', 'd5']),
    strings('title', ['Four', 'Five']),
    strings('text', ['fourth', 'fifth']),
  ]),
  'queries/test-00000-of-00001.parquet': parquet([
    strings('_id', ['q1', 'q2']),
    strings('text', ['one', 'two']),
  ]),
};

const SHARDS = {
  ...TOPIC_SHARDS,
  'data/test-00000-of-00001.parquet': parquet([
    strings('query-id', ['q1', 'q2']),
    strings('corpus-id', ['d4', 'd2']),
    { name: 'score', data: [1n, 2n], type: 'INT64' },
  ]),
};

void test('read of a split of parquet shards that the card names by a glob gives one corpus of the shards in their order, get of a document in either shard and in a later row group, undefined for an id it lacks, the queries and the qrels with an INT64 score', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('shards-', {
    files: SHARDS,
  });

  // Act
  const read = await new HfDatasetLayout({ split: 'test' }).read(
    new DirFileSystem(folder.path),
  );

  // Assert
  const qrels: unknown = JSON.parse(new JsonQrels().stringify(read.qrels));
  assert.deepEqual(
    {
      size: read.corpus.size,
      documents: await Array.fromAsync(read.corpus),
      get: await Promise.all(
        ['d5', 'd2', 'd3', 'nope'].map((id) => read.corpus.get(id)),
      ),
      queries: read.queries,
      qrels,
    },
    {
      size: 5,
      documents: [
        ['d1', { title: 'One', text: 'first' }],
        ['d2', { title: undefined, text: 'second' }],
        ['d3', { title: 'Three', text: 'third' }],
        ['d4', { title: 'Four', text: 'fourth' }],
        ['d5', { title: 'Five', text: 'fifth' }],
      ],
      // d3 is in the second row group of the first shard.
      get: [
        { title: 'Five', text: 'fifth' },
        { title: undefined, text: 'second' },
        { title: 'Three', text: 'third' },
        undefined,
      ],
      queries: new Map([
        ['q1', 'one'],
        ['q2', 'two'],
      ]),
      qrels: { q1: { d4: 1 }, q2: { d2: 2 } },
    },
  );
});

void test.each(
  [
    {
      name: 'a glob',
      path: 'corpus/test-*',
    },
    {
      name: 'the names of its files',
      path: '\n    - corpus/test-00000-of-00002.parquet\n    - corpus/test-00001-of-00002.parquet',
    },
  ],
  ({ name, path }) =>
    test(`readTopics of a corpus split that the card names by ${name} lists each folder once and gives every document`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('named-', {
        files: {
          ...SHARDS,
          'README.md': CARD.replace(
            'path: corpus/test-*',
            `path: ${path}`,
          ).replace(
            'path: queries/test-*',
            'path: queries/test-00000-of-00001.parquet',
          ),
        },
      });
      const fileSystem = new ListedFileSystem(folder.path);

      // Act
      const topics = await new HfDatasetLayout({ split: 'test' }).readTopics(
        fileSystem,
      );

      // Assert
      assert.deepEqual(
        {
          listed: fileSystem.listed.toSorted(),
          ids: (await Array.fromAsync(topics.corpus)).map(([id]) => id),
        },
        {
          listed: ['.', 'corpus', 'data', 'queries'],
          ids: ['d1', 'd2', 'd3', 'd4', 'd5'],
        },
      );
    }),
);

void test.each(
  [
    {
      name: 'an _id that a second shard holds again',
      shard: parquet([
        strings('_id', ['d6', 'd2']),
        strings('text', ['sixth', 'again']),
      ]),
      error:
        /^RefusedDataError: corpus\/test-00001-of-00002\.parquet: row 2: the _id or id "d2" is listed a second time$/,
    },
    {
      name: 'an empty _id',
      shard: parquet([
        strings('_id', ['d6', '']),
        strings('text', ['sixth', 'seventh']),
      ]),
      error:
        /^RefusedDataError: corpus\/test-00001-of-00002\.parquet: row 2: _id is a non-empty string or a number, not ""$/,
    },
    {
      name: 'a text that is missing',
      shard: parquet([
        strings('_id', ['d6', 'd7']),
        strings('text', ['sixth', null]),
      ]),
      error:
        /^RefusedDataError: corpus\/test-00001-of-00002\.parquet: row 2: text is a string, not undefined$/,
    },
  ],
  ({ name, shard, error }) =>
    test(`read of a parquet split refuses ${name} with an error that names the shard and the row`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('refused-', {
        files: { ...SHARDS, 'corpus/test-00001-of-00002.parquet': shard },
      });

      // Act
      const read = new HfDatasetLayout({ split: 'test' }).read(
        new DirFileSystem(folder.path),
      );

      // Assert
      await assert.rejects(read, (thrown: unknown) =>
        error.test(String(thrown)),
      );
    }),
);

// A shard of qrels as push_to_hub writes it.
const qrelsShard = (
  rows: ReadonlyArray<
    readonly [query: string, document: string, grade: bigint]
  >,
) =>
  parquet([
    strings(
      'query-id',
      rows.map(([query]) => query),
    ),
    strings(
      'corpus-id',
      rows.map(([, document]) => document),
    ),
    { name: 'score', data: rows.map(([, , grade]) => grade), type: 'INT64' },
  ]);

void test.each(
  [
    {
      name: 'gives the grades of both, also of a query that both grade',
      first: qrelsShard([['q1', 'd4', 1n]]),
      second: qrelsShard([
        ['q1', 'd5', 2n],
        ['q2', 'd2', 0n],
      ]),
      qrels: { q1: { d4: 1, d5: 2 }, q2: { d2: 0 } },
    },
    {
      name: 'of which the first has no row gives the grades of the other',
      first: qrelsShard([]),
      second: qrelsShard([['q2', 'd2', 2n]]),
      qrels: { q2: { d2: 2 } },
    },
  ],
  ({ name, first, second, qrels }) =>
    test(`read of a split whose qrels are in two files ${name}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('qrels-', {
        files: {
          ...TOPIC_SHARDS,
          'data/test-00000-of-00002.parquet': first,
          'data/test-00001-of-00002.parquet': second,
        },
      });

      // Act
      const read = await new HfDatasetLayout({ split: 'test' }).read(
        new DirFileSystem(folder.path),
      );

      // Assert
      assert.deepEqual(
        JSON.parse(new JsonQrels().stringify(read.qrels)),
        qrels,
      );
    }),
);

void test.each(
  [
    {
      name: 'a pair graded in both, with the row of the second file',
      first: qrelsShard([['q1', 'd4', 1n]]),
      second: qrelsShard([
        ['q2', 'd2', 0n],
        ['q1', 'd4', 2n],
      ]),
      message:
        'data/test-00001-of-00002.parquet: row 2: the document "d4" of the query "q1" is graded a second time',
    },
    {
      name: 'an empty query id, with its row',
      first: qrelsShard([['q1', 'd4', 1n]]),
      second: qrelsShard([['', 'd2', 1n]]),
      message:
        'data/test-00001-of-00002.parquet: row 1: query-id is a non-empty string or a number, not ""',
    },
    {
      name: 'no row in either, with the names of both',
      first: qrelsShard([]),
      second: qrelsShard([]),
      message:
        'data/test-00000-of-00002.parquet, data/test-00001-of-00002.parquet: the qrels hold one query or more, not none',
    },
  ],
  ({ name, first, second, message }) =>
    test(`read of a split whose qrels are in two files refuses ${name}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('qrels-', {
        files: {
          ...TOPIC_SHARDS,
          'data/test-00000-of-00002.parquet': first,
          'data/test-00001-of-00002.parquet': second,
        },
      });

      // Act
      const read = new HfDatasetLayout({ split: 'test' }).read(
        new DirFileSystem(folder.path),
      );

      // Assert
      await assert.rejects(read, new RefusedDataError(message));
    }),
);

void test('readTopics of parquet shards from a file system whose reads give fewer bytes than asked gives every document and query, and get of a document in a later row group', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('short-', {
    files: SHARDS,
  });

  // Act
  const { corpus, queries } = await new HfDatasetLayout({
    split: 'test',
  }).readTopics(new ShortReadFileSystem(folder.path));

  // Assert
  assert.deepEqual(
    {
      documents: await Array.fromAsync(corpus),
      get: await corpus.get('d3'),
      queries,
    },
    {
      documents: [
        ['d1', { title: 'One', text: 'first' }],
        ['d2', { title: undefined, text: 'second' }],
        ['d3', { title: 'Three', text: 'third' }],
        ['d4', { title: 'Four', text: 'fourth' }],
        ['d5', { title: 'Five', text: 'fifth' }],
      ],
      get: { title: 'Three', text: 'third' },
      queries: new Map([
        ['q1', 'one'],
        ['q2', 'two'],
      ]),
    },
  );
});

void test('a pass over a parquet corpus whose shard is cut short while the pass has it open gives the row group it read and rejects with an UnexpectedEndOfFileError that names the shard and the bytes it lacks', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('cut-', {
    files: SHARDS,
  });
  const { corpus } = await new HfDatasetLayout({
    split: 'test',
  }).readTopics(new DirFileSystem(folder.path));
  const ids: string[] = [];

  // Act: the first row group is d1 and d2, and the second starts past byte 4.
  const pass = async () => {
    for await (const [id] of corpus) {
      ids.push(id);
      await truncate(
        join(folder.path, 'corpus/test-00000-of-00002.parquet'),
        4,
      );
    }
  };

  // Assert
  await assert.rejects(
    pass,
    /^UnexpectedEndOfFileError: corpus\/test-00000-of-00002\.parquet gave 0 of the \d+ bytes at \d+: the file ends there, so get the whole file again$/,
  );
  assert.deepEqual(ids, ['d1', 'd2']);
});

// The first shard of the corpus. Its pages start at byte 4, after the magic
// number, and its metadata ends 8 bytes before its end.
const SHARD = SHARDS['corpus/test-00000-of-00002.parquet'];
// A shard whose pages are longer than its metadata.
const LONG_SHARD = parquet([
  strings('_id', ['d1']),
  strings('text', [Array.from({ length: 2000 }, (_, at) => at).join(' ')]),
]);

void test.each(
  [
    { damage: 'is cut short', shard: SHARD.slice(0, 40), says: 'not a' },
    {
      damage: 'has metadata that is no Thrift',
      shard: SHARD.with(-9, 0xff).fill(0xff, -60, -8),
      says: 'cannot be decoded as',
    },
    {
      damage:
        'lost its pages, so its metadata names bytes that it does not have',
      shard: LONG_SHARD.slice(-1000),
      says: 'cannot be decoded as',
    },
  ],
  ({ damage, shard, says }) =>
    test(`readTopics refuses a parquet shard that ${damage} with a RefusedDataError that names it and has the error of the decode as its cause`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('damaged-', {
        files: { ...SHARDS, 'corpus/test-00000-of-00002.parquet': shard },
      });

      // Act
      const read = new HfDatasetLayout({ split: 'test' }).readTopics(
        new DirFileSystem(folder.path),
      );

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.ok(
          error.message.startsWith(
            `corpus/test-00000-of-00002.parquet: ${says} parquet`,
          ),
          error.message,
        );
        assert.ok(Error.isError(error.cause));
        return true;
      });
    }),
);

void test('readTopics rejects with the error of a read that fails in the middle of a parquet shard, as it is', async () => {
  // Arrange: the first read of the shard gives its metadata, the next fails.
  await using folder = await new TemporaryFiles().directory('failed-read-', {
    files: SHARDS,
  });
  const files = new DirFileSystem(folder.path);
  const failure = Object.assign(new Error('EIO: i/o error, read'), {
    code: 'EIO',
  });
  const failing: FileSystem = {
    open: async (name) => {
      const file = await files.open(name);
      if (!name.startsWith('corpus/')) return file;
      const read = file.read.bind(file);
      let reads = 0;
      return Object.assign(file, {
        read: (
          buffer: Uint8Array,
          offset: number,
          length: number,
          position: number,
        ) => {
          reads += 1;
          return reads === 1
            ? read(buffer, offset, length, position)
            : Promise.reject(failure);
        },
      });
    },
    readDir: (name) => files.readDir(name),
    snapshot: () => files.snapshot(),
  };

  // Act
  const topics = new HfDatasetLayout({ split: 'test' }).readTopics(failing);

  // Assert
  await assert.rejects(topics, (error: unknown) => error === failure);
});

void test('write to a repository whose corpus split is a glob of parquet shards refuses with a RangeError, since write adds rows to one parquet file', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('write-', {
    files: SHARDS,
  });
  const layout = new HfDatasetLayout({ split: 'test' });
  const topics = await layout.readTopics(new DirFileSystem(folder.path));

  // Act
  const write = layout.write(
    new Topics({ ...topics, ignoreIdenticalIds: false }),
    folder.path,
  );

  // Assert
  await assert.rejects(
    write,
    /^RangeError: write changed nothing in .*: The split "test" of the config "corpus" names the paths \["corpus\/test-\*"\], and write adds rows to one parquet file \(\.parquet\)\. Instead, /,
  );
});

// Two files that pyarrow wrote, of mteb/MSMARCO_test_top_250_only_w_correct-v2
// at the commit 94fbe7a44c4b2b6a4f663879aa34edb76aca0b8d: its queries (43
// rows, one row group) and its qrels (9,260 rows in 10 row groups, an INT64
// score); see fixtures/hub-parquet/README.md.
const HUB = join(import.meta.dirname, 'fixtures/hub-parquet');
const HUB_QUERIES = readFileSync(
  join(HUB, 'queries/test-00000-of-00001.parquet'),
);
const HUB_QRELS = readFileSync(join(HUB, 'data/test-00000-of-00001.parquet'));

void test('read of the parquet files that pyarrow wrote for a Hub dataset gives each row in the order of the file, get of a row by its id, and every grade of the qrels across their row groups', async () => {
  // Arrange: the corpus config names the queries file, the one file of
  // _id and text rows small enough to keep.
  await using folder = await new TemporaryFiles().directory('hub-', {
    files: {
      'README.md': CARD.replace(
        'path: corpus/test-*',
        'path: queries/test-00000-of-00001.parquet',
      ),
      'queries/test-00000-of-00001.parquet': HUB_QUERIES,
      'data/test-00000-of-00001.parquet': HUB_QRELS,
    },
  });

  // Act
  const read = await new HfDatasetLayout({ split: 'test' }).read(
    new DirFileSystem(folder.path),
  );

  // Assert
  const documents = await Array.fromAsync(read.corpus);
  let grades = 0;
  for (const query of read.qrels.queries)
    grades += read.qrels.case(query).expected.size;
  assert.deepEqual(
    {
      size: read.corpus.size,
      first: documents.slice(0, 3),
      last: documents.at(-1),
      get: await read.corpus.get('47923'),
      queries: read.queries.size,
      judged: [...read.qrels.queries].length,
      grades,
      firstAndLastGrade: [
        read.qrels.case('19335').expected.get('1017759'),
        read.qrels.case('1133167').expected.get('977421'),
      ],
    },
    {
      size: 43,
      first: [
        [
          '19335',
          {
            title: undefined,
            text: 'anthropological definition of environment',
          },
        ],
        [
          '47923',
          {
            title: undefined,
            text: 'axon terminals or synaptic knob definition',
          },
        ],
        [
          '87181',
          { title: undefined, text: 'causes of left ventricular hypertrophy' },
        ],
      ],
      last: [
        '1133167',
        { title: undefined, text: 'how is the weather in jamaica' },
      ],
      get: {
        title: undefined,
        text: 'axon terminals or synaptic knob definition',
      },
      queries: 43,
      judged: 43,
      grades: 9260,
      firstAndLastGrade: [0, 0],
    },
  );
});

// The first column chunk of the queries starts at byte 4 and has 433 bytes, and
// the footer starts at byte 2085. Each case changes one bit of the footer.
void test.each(
  [
    { damage: 'has no offset and no size', byte: 2153, bit: 4, chunk: 0 },
    { damage: 'has an offset below 0', byte: 2169, bit: 0, chunk: 0 },
    { damage: 'has a size below 0', byte: 2166, bit: 0, chunk: 0 },
    { damage: 'ends in the footer', byte: 2167, bit: 5, chunk: 0 },
    { damage: 'has its data after the footer', byte: 2242, bit: 5, chunk: 1 },
  ],
  ({ damage, byte, bit, chunk }) =>
    test(`read refuses a parquet file with a column chunk that ${damage} with a RefusedDataError that names the file and the chunk`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('footer-', {
        files: {
          ...SHARDS,
          'queries/test-00000-of-00001.parquet': HUB_QUERIES.with(
            byte,
            HUB_QUERIES.readUInt8(byte) ^ (1 << bit),
          ),
        },
      });

      // Act
      const read = new HfDatasetLayout({ split: 'test' }).read(
        new DirFileSystem(folder.path),
      );

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.equal(
          error.message,
          `queries/test-00000-of-00001.parquet: cannot be decoded as parquet: column chunk ${chunk} of row group 0 is not in the bytes before the footer`,
        );
        return true;
      });
    }),
);

// The parquet file with the same pages and a footer that `change` changed. It
// also gets the byte where the footer starts.
function withFooter(
  file: Uint8Array,
  change: (metadata: FileMetaData, footerStart: bigint) => void,
): Uint8Array {
  const metadata = parquetMetadata(file);
  const footerStart = file.length - 8 - metadata.metadata_length;
  change(metadata, BigInt(footerStart));
  const writer = new ByteWriter();
  writer.appendBytes(file.subarray(0, footerStart));
  writeMetadata(writer, metadata);
  writer.appendBytes(Buffer.from('PAR1'));
  return writer.getBytes();
}

// The metadata of one column chunk of a footer.
function chunkOf(
  { row_groups }: FileMetaData,
  group: number,
  column: number,
): ColumnMetaData {
  const chunk = row_groups[group]?.columns[column]?.meta_data;
  assert.ok(chunk);
  return chunk;
}

// Each chunk of the qrels has a dictionary, which starts before its data.
void test.each(
  [
    {
      damage: 'is in the second row group and has an offset below 0',
      group: 1,
      change: (chunk: ColumnMetaData) => {
        chunk.data_page_offset = -1n;
      },
    },
    {
      damage: 'has an offset of another type than its dictionary offset',
      group: 0,
      change: (chunk: ColumnMetaData) => {
        Object.assign(chunk, {
          data_page_offset: Number(chunk.data_page_offset),
        });
      },
    },
    {
      damage: 'lacks only its size',
      group: 0,
      change: (chunk: ColumnMetaData) => {
        Reflect.deleteProperty(chunk, 'total_compressed_size');
      },
    },
    {
      damage: 'has a dictionary offset below 0',
      group: 0,
      change: (chunk: ColumnMetaData) => {
        chunk.dictionary_page_offset = -1n;
      },
    },
    {
      damage: 'has the dictionary offset 0 and ends in the footer by its data',
      group: 0,
      change: (chunk: ColumnMetaData, footerStart: bigint) => {
        chunk.dictionary_page_offset = 0n;
        chunk.total_compressed_size = footerStart - chunk.data_page_offset + 1n;
      },
    },
    {
      damage: 'ends 1 byte past the start of the footer',
      group: 0,
      change: (chunk: ColumnMetaData, footerStart: bigint) => {
        const start = chunk.dictionary_page_offset ?? chunk.data_page_offset;
        chunk.total_compressed_size = footerStart - start + 1n;
      },
    },
  ],
  ({ damage, group, change }) =>
    test(`read refuses a parquet file with a column chunk that ${damage} with a RefusedDataError that names the file, the chunk and its row group`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('footer-', {
        files: {
          ...SHARDS,
          'data/test-00000-of-00001.parquet': withFooter(
            HUB_QRELS,
            (metadata, footerStart) => {
              change(chunkOf(metadata, group, 0), footerStart);
            },
          ),
        },
      });

      // Act
      const read = new HfDatasetLayout({ split: 'test' }).read(
        new DirFileSystem(folder.path),
      );

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.equal(
          error.message,
          `data/test-00000-of-00001.parquet: cannot be decoded as parquet: column chunk 0 of row group ${group} is not in the bytes before the footer`,
        );
        return true;
      });
    }),
);

// The row group `group` of a footer.
function rowGroup({ row_groups }: FileMetaData, group: number): RowGroup {
  const found = row_groups[group];
  assert.ok(found);
  return found;
}

// The qrels have 1,000 rows in each row group but the last, which has 260. No
// column of theirs is a list, so each column chunk counts a value for each row.
void test.each(
  [
    {
      damage: 'a row group whose row count is below 0',
      change: (metadata: FileMetaData) => {
        rowGroup(metadata, 3).num_rows = -1n;
      },
      says: 'the row count of row group 3 is a whole number of 0 or more, not -1',
    },
    {
      damage: 'a row group that lacks its row count',
      change: (metadata: FileMetaData) => {
        Reflect.deleteProperty(rowGroup(metadata, 0), 'num_rows');
      },
      says: 'the row count of row group 0 is a whole number of 0 or more, not undefined',
    },
    ...[2, 2.5, NaN].map((count) => ({
      damage: `the row count ${count} as a DOUBLE`,
      change: (metadata: FileMetaData) => {
        Object.assign(rowGroup(metadata, 0), { num_rows: count });
      },
      says: `the row count of row group 0 is a whole number of 0 or more, not ${count}`,
    })),
    {
      damage: 'a last row group that lacks a column chunk',
      change: (metadata: FileMetaData) => {
        rowGroup(metadata, 9).columns.pop();
      },
      says: 'row group 9 has 3 column chunks, one for each column of the schema, not 2',
    },
    {
      damage: 'a first row group that lacks a column chunk',
      change: (metadata: FileMetaData) => {
        rowGroup(metadata, 0).columns.pop();
      },
      says: 'row group 0 has 3 column chunks, one for each column of the schema, not 2',
    },
    {
      // hyparquet itself refuses one that has statistics, as it decodes them.
      damage: 'a column chunk too many, which has no statistics',
      change: (metadata: FileMetaData) => {
        const { columns } = rowGroup(metadata, 0);
        const extra = structuredClone(columns[2]);
        assert.ok(extra?.meta_data);
        delete extra.meta_data.statistics;
        columns.push(extra);
      },
      says: 'row group 0 has 3 column chunks, one for each column of the schema, not 4',
    },
    {
      damage: 'a column chunk that counts a value less than its rows',
      change: (metadata: FileMetaData) => {
        chunkOf(metadata, 0, 0).num_values = 999n;
      },
      says: 'column chunk 0 of row group 0, "query-id", counts 1000 values or more, at least one for each row, not 999',
    },
    {
      damage: 'a column chunk that lacks its count of values',
      change: (metadata: FileMetaData) => {
        Reflect.deleteProperty(chunkOf(metadata, 1, 1), 'num_values');
      },
      says: 'column chunk 1 of row group 1, "corpus-id", counts 1000 values or more, at least one for each row, not undefined',
    },
    {
      damage: 'a column chunk that counts a value more than its rows',
      change: (metadata: FileMetaData) => {
        chunkOf(metadata, 9, 2).num_values = 261n;
      },
      says: 'column chunk 2 of row group 9, "score", counts 260 values, one for each row, not 261',
    },
    {
      damage: 'a row group that counts fewer rows than it has',
      change: (metadata: FileMetaData) => {
        rowGroup(metadata, 0).num_rows = 0n;
      },
      says: 'column chunk 0 of row group 0, "query-id", counts 0 values, one for each row, not 1000',
    },
    {
      // An array cannot have so many rows, so without the check the read fails
      // at once. A count that an array can have, such as 2^28, would end the
      // process of the tests by memory.
      damage: 'a row group that counts 2^60 rows',
      change: (metadata: FileMetaData) => {
        rowGroup(metadata, 0).num_rows = 2n ** 60n;
      },
      says: 'column chunk 0 of row group 0, "query-id", counts 1152921504606846976 values or more, at least one for each row, not 1000',
    },
    {
      damage: 'a row group that counts 2^53 + 1 rows and 2^53 values',
      change: (metadata: FileMetaData) => {
        rowGroup(metadata, 0).num_rows = 2n ** 53n + 1n;
        for (const column of [0, 1, 2])
          chunkOf(metadata, 0, column).num_values = 2n ** 53n;
      },
      says: 'column chunk 0 of row group 0, "query-id", counts 9007199254740993 values or more, at least one for each row, not 9007199254740992',
    },
    {
      // The words of hyparquet, which refuses it.
      damage: 'a column chunk with no metadata',
      change: (metadata: FileMetaData) => {
        const chunk = rowGroup(metadata, 0).columns[1];
        assert.ok(chunk);
        delete chunk.meta_data;
      },
      says: 'parquet column metadata is undefined',
    },
  ],
  ({ damage, change, says }) =>
    test(`read refuses a parquet file whose footer has ${damage} with a RefusedDataError that names the file and shows the count`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('counts-', {
        files: {
          ...SHARDS,
          'data/test-00000-of-00001.parquet': withFooter(HUB_QRELS, change),
        },
      });

      // Act
      const read = new HfDatasetLayout({ split: 'test' }).read(
        new DirFileSystem(folder.path),
      );

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.equal(
          error.message,
          `data/test-00000-of-00001.parquet: cannot be decoded as parquet: ${says}`,
        );
        return true;
      });
    }),
);

const textColumn = (
  name: string,
  repetition_type: 'REQUIRED' | 'OPTIONAL' = 'OPTIONAL',
) => ({
  name,
  type: 'BYTE_ARRAY' as const,
  converted_type: 'UTF8' as const,
  repetition_type,
});

// Three queries in two row groups. `tags` is a list, whose column chunk counts
// each tag, and one value for a null and for an empty list: 3 values for the
// two rows of the first row group.
const LISTS = new Uint8Array(
  parquetWriteBuffer({
    columnData: [
      { name: '_id', data: ['q1', 'q2', 'q3'] },
      { name: 'tags', data: [['a', 'b'], [], null] },
    ],
    schema: [
      { name: 'root', num_children: 2 },
      textColumn('_id', 'REQUIRED'),
      {
        name: 'tags',
        converted_type: 'LIST',
        repetition_type: 'OPTIONAL',
        num_children: 1,
      },
      { name: 'list', repetition_type: 'REPEATED', num_children: 1 },
      textColumn('element'),
    ],
    rowGroupSize: 2,
  }),
);

// The query is every field of its row.
const EVERY_FIELD: QueryFormat<Readonly<Record<string, unknown>>> = {
  fields: [],
  parse: (fields) => fields,
  stringify: (query) => query,
};

void test.each(
  [
    {
      name: 'a column of lists, whose column chunk counts more values than rows',
      file: LISTS,
      queries: [
        ['q1', { tags: ['a', 'b'] }],
        ['q2', { tags: [] }],
        ['q3', {}],
      ],
    },
    {
      // The writer cannot write one. The levels of its values are those of the
      // list, whose repetition moves from the group to its field.
      name: 'a field that is repeated in no repeated group, whose column chunk counts more values than rows',
      file: withFooter(LISTS, ({ schema }) => {
        const [, , tags, list, element] = schema;
        assert.ok(tags);
        assert.ok(list);
        assert.ok(element);
        delete tags.converted_type;
        list.repetition_type = 'OPTIONAL';
        element.repetition_type = 'REPEATED';
      }),
      queries: [
        ['q1', { tags: { list: { element: ['a', 'b'] } } }],
        ['q2', { tags: { list: null } }],
        ['q3', {}],
      ],
    },
    {
      name: 'a column of lists of structs, whose column chunk counts more values than rows',
      file: new Uint8Array(
        parquetWriteBuffer({
          columnData: [
            { name: '_id', data: ['q1', 'q2'] },
            { name: 'tags', data: [[{ a: 'x' }, { a: 'y' }], [{ a: 'z' }]] },
          ],
          schema: [
            { name: 'root', num_children: 2 },
            textColumn('_id', 'REQUIRED'),
            {
              name: 'tags',
              converted_type: 'LIST',
              repetition_type: 'OPTIONAL',
              num_children: 1,
            },
            { name: 'list', repetition_type: 'REPEATED', num_children: 1 },
            { name: 'element', repetition_type: 'OPTIONAL', num_children: 1 },
            textColumn('a'),
          ],
        }),
      ),
      queries: [
        ['q1', { tags: [{ a: 'x' }, { a: 'y' }] }],
        ['q2', { tags: [{ a: 'z' }] }],
      ],
    },
    {
      name: 'a struct column of two fields, which has two column chunks',
      file: new Uint8Array(
        parquetWriteBuffer({
          columnData: [
            { name: '_id', data: ['q1', 'q2'] },
            {
              name: 'source',
              data: [
                { site: 'x', page: 'y' },
                { site: 'z', page: 'w' },
              ],
            },
          ],
          schema: [
            { name: 'root', num_children: 2 },
            textColumn('_id', 'REQUIRED'),
            { name: 'source', repetition_type: 'OPTIONAL', num_children: 2 },
            textColumn('site'),
            textColumn('page'),
          ],
        }),
      ),
      queries: [
        ['q1', { source: { site: 'x', page: 'y' } }],
        ['q2', { source: { site: 'z', page: 'w' } }],
      ],
    },
  ] satisfies {
    name: string;
    file: Uint8Array;
    queries: [string, Record<string, unknown>][];
  }[],
  ({ name, file, queries }) =>
    test(`readTopics gives every row of a parquet file with ${name}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('nested-', {
        files: { ...SHARDS, 'queries/test-00000-of-00001.parquet': file },
      });

      // Act
      const read = await new HfDatasetLayout({
        split: 'test',
        queries: EVERY_FIELD,
      }).readTopics(new DirFileSystem(folder.path));

      // Assert
      assert.deepEqual(read.queries, new Map<string, unknown>(queries));
    }),
);

void test.each(
  [
    {
      damage: 'whose column of lists counts fewer values than rows',
      column: 1,
      values: 1n,
      says: 'column chunk 1 of row group 0, "tags.list.element", counts 2 values or more, at least one for each row, not 1',
    },
    {
      damage:
        'whose column beside a column of lists counts a value more than its rows',
      column: 0,
      values: 3n,
      says: 'column chunk 0 of row group 0, "_id", counts 2 values, one for each row, not 3',
    },
  ],
  ({ damage, column, values, says }) =>
    test(`readTopics refuses a parquet file ${damage} with a RefusedDataError that names the file and the column`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('lists-', {
        files: {
          ...SHARDS,
          'queries/test-00000-of-00001.parquet': withFooter(
            LISTS,
            (metadata) => {
              chunkOf(metadata, 0, column).num_values = values;
            },
          ),
        },
      });

      // Act
      const read = new HfDatasetLayout({
        split: 'test',
        queries: EVERY_FIELD,
      }).readTopics(new DirFileSystem(folder.path));

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.equal(
          error.message,
          `queries/test-00000-of-00001.parquet: cannot be decoded as parquet: ${says}`,
        );
        return true;
      });
    }),
);

void test('readTopics refuses a parquet file for the false row count of its second row group before it reads the first, whose first row has an empty _id', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('order-', {
    files: {
      ...SHARDS,
      'queries/test-00000-of-00001.parquet': withFooter(
        parquet([
          strings('_id', ['', 'q2', 'q3']),
          strings('text', ['one', 'two', 'three']),
        ]),
        (metadata) => {
          rowGroup(metadata, 1).num_rows = -1n;
        },
      ),
    },
  });

  // Act
  const read = new HfDatasetLayout({ split: 'test' }).readTopics(
    new DirFileSystem(folder.path),
  );

  // Assert
  await assert.rejects(read, (error: unknown) => {
    assert.ok(error instanceof RefusedDataError);
    assert.equal(
      error.message,
      'queries/test-00000-of-00001.parquet: cannot be decoded as parquet: the row count of row group 1 is a whole number of 0 or more, not -1',
    );
    return true;
  });
});

void test('readTopics reads a parquet shard of 0 rows as no documents', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('no-rows-', {
    files: {
      ...SHARDS,
      'corpus/test-00001-of-00002.parquet': parquet([
        strings('_id', []),
        strings('text', []),
      ]),
    },
  });

  // Act
  const { corpus } = await new HfDatasetLayout({ split: 'test' }).readTopics(
    new DirFileSystem(folder.path),
  );

  // Assert
  const ids = (await Array.fromAsync(corpus)).map(([id]) => id);
  assert.deepEqual(ids, ['d1', 'd2', 'd3']);
});

// The queries that the writer makes: one row group, and no dictionary.
void test.each(
  [
    {
      name: 'gives the dictionary offset 0 for a column with no dictionary',
      change: (metadata: FileMetaData) => {
        const chunk = chunkOf(metadata, 0, 0);
        assert.equal(chunk.dictionary_page_offset, undefined);
        chunk.dictionary_page_offset = 0n;
      },
    },
    {
      name: 'ends its last column chunk where the footer starts',
      change: (metadata: FileMetaData, footerStart: bigint) => {
        const chunk = chunkOf(metadata, 0, 1);
        chunk.total_compressed_size = footerStart - chunk.data_page_offset;
      },
    },
    {
      name: 'counts 0 rows for the whole file, as some writers do',
      change: (metadata: FileMetaData) => {
        metadata.num_rows = 0n;
      },
    },
    {
      name: 'has a group with no children, which has no column chunk',
      change: ({ schema }: FileMetaData) => {
        const [root] = schema;
        assert.ok(root);
        root.num_children = 3;
        schema.push({
          name: 'empty',
          repetition_type: 'OPTIONAL',
          num_children: 0,
        });
      },
    },
    {
      name: 'has a last row group of no rows, whose chunks have no bytes and start where the footer starts',
      change: (metadata: FileMetaData, footerStart: bigint) => {
        const empty = structuredClone(metadata.row_groups[0]);
        assert.ok(empty);
        empty.num_rows = 0n;
        for (const { meta_data } of empty.columns)
          Object.assign(meta_data ?? {}, {
            num_values: 0n,
            data_page_offset: footerStart,
            total_compressed_size: 0n,
          });
        metadata.row_groups.push(empty);
      },
    },
  ],
  ({ name, change }) =>
    test(`read gives every row of a parquet file whose footer ${name}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('footer-', {
        files: {
          ...SHARDS,
          'queries/test-00000-of-00001.parquet': withFooter(
            SHARDS['queries/test-00000-of-00001.parquet'],
            change,
          ),
        },
      });

      // Act
      const { queries } = await new HfDatasetLayout({ split: 'test' }).read(
        new DirFileSystem(folder.path),
      );

      // Assert
      assert.deepEqual(
        queries,
        new Map([
          ['q1', 'one'],
          ['q2', 'two'],
        ]),
      );
    }),
);

// The changed byte of the second case moves a column within the bytes before the
// footer, so the check of the footer lets it through. One read of its row group
// then fails while the decode of other bytes fails first.
void test.each(
  [
    {
      damage: 'whose footer places a column out of the file',
      byte: 80_493,
      flip: 0xff,
    },
    {
      damage: 'whose footer moves a column to the bytes of another one',
      byte: 79_078,
      flip: 0b100,
    },
  ],
  ({ damage, byte, flip }) =>
    test(`read refuses a parquet file ${damage} with a RefusedDataError that names it, and leaves no unhandled rejection, which would end the process`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('unhandled-', {
        files: {
          ...SHARDS,
          'data/test-00000-of-00001.parquet': HUB_QRELS.with(
            byte,
            HUB_QRELS.readUInt8(byte) ^ flip,
          ),
        },
      });
      const unhandled: unknown[] = [];
      const keep = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', keep);

      try {
        // Act
        const read = new HfDatasetLayout({ split: 'test' }).read(
          new DirFileSystem(folder.path),
        );

        // Assert
        await assert.rejects(read, (error: unknown) => {
          assert.ok(error instanceof RefusedDataError);
          assert.match(
            error.message,
            /^data\/test-00000-of-00001\.parquet: cannot be decoded as parquet: /,
          );
          return true;
        });
        await setImmediate();
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', keep);
      }
    }),
);

// A corpus shard of five rows in three row groups, with the codec of the
// writer's compressor: SNAPPY, which hyparquet decodes alone, or ZSTD and
// GZIP, which pyarrow reads and hyparquet-compressors adds.
void test.each(
  [
    { codec: 'SNAPPY' as const, compressors: {} },
    {
      codec: 'ZSTD' as const,
      compressors: {
        ZSTD: (input: Uint8Array) => new Uint8Array(zstdCompressSync(input)),
      },
    },
    {
      codec: 'GZIP' as const,
      compressors: {
        GZIP: (input: Uint8Array) => new Uint8Array(gzipSync(input)),
      },
    },
  ],
  ({ codec, compressors }) =>
    test(`readTopics of a ${codec} shard of three row groups gives each row in order and get of the last row`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('codec-', {
        files: {
          'README.md': CARD,
          'queries/test-00000-of-00001.parquet':
            SHARDS['queries/test-00000-of-00001.parquet'],
          'corpus/test-00000-of-00001.parquet': new Uint8Array(
            parquetWriteBuffer({
              columnData: [
                strings('_id', ['e1', 'e2', 'e3', 'e4', 'e5']),
                strings('text', ['one', 'two', 'three', 'four', 'five']),
              ],
              rowGroupSize: 2,
              codec,
              compressors,
            }),
          ),
        },
      });

      // Act
      const { corpus } = await new HfDatasetLayout({
        split: 'test',
      }).readTopics(new DirFileSystem(folder.path));

      // Assert
      assert.deepEqual(
        {
          ids: (await Array.fromAsync(corpus)).map(([id]) => id),
          last: await corpus.get('e5'),
        },
        {
          ids: ['e1', 'e2', 'e3', 'e4', 'e5'],
          last: { title: undefined, text: 'five' },
        },
      );
    }),
);

void test.each(
  [
    {
      name: 'replaced by a shard of other ids',
      change: (path: string) =>
        writeFile(
          path,
          parquet([strings('_id', ['x4', 'x5']), strings('text', ['a', 'b'])]),
        ),
    },
    {
      name: 'cut short',
      change: (path: string) => truncate(path, 100),
    },
  ],
  ({ name, change }) =>
    test(`get of a parquet corpus whose shard was ${name} after the read rejects with an Error that names the shard`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('changed-', {
        files: SHARDS,
      });
      const { corpus } = await new HfDatasetLayout({
        split: 'test',
      }).readTopics(new DirFileSystem(folder.path));
      await change(join(folder.path, 'corpus/test-00001-of-00002.parquet'));

      // Act
      const get = corpus.get('d5');

      // Assert
      await assert.rejects(
        get,
        (error: unknown) =>
          Error.isError(error) &&
          error.constructor === Error &&
          /^corpus\/test-00001-of-00002\.parquet: row 2: the file changed after the read and no longer holds the row of "d5" here$/.test(
            error.message,
          ),
      );
    }),
);
