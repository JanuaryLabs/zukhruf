import assert from 'node:assert/strict';
import { once } from 'node:events';
import { constants, existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
} from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';

import { parquetMetadata } from 'hyparquet';
import { parquetWriteBuffer } from 'hyparquet-writer';

import { DirFileSystem, FileNotFoundError, TemporaryFiles } from '@zukhruf/fs';
import { DatasetCard } from '@zukhruf/hugging-face';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import {
  HfDatasetLayout,
  MemoryCorpus,
  Qrels,
  RefusedDataError,
  TestCollection,
  Topics,
} from './index.ts';

// The folders and cards that write supports, and those that it refuses before
// it changes a byte (ranking ADR 0027).

type Split = 'dev' | 'test' | 'train';
type Target = Split | 'Dev' | 'validation';

// The queries of one write: a graded one is a test collection, and the other
// is topics.
type Write = {
  readonly subset?: string;
  readonly split: Target;
  readonly graded: boolean;
  readonly ids: readonly string[];
};

const topics = (split: Target, ...ids: readonly string[]): Write => ({
  split,
  graded: false,
  ids,
});
const collection = (split: Target, ...ids: readonly string[]): Write => ({
  split,
  graded: true,
  ids,
});

const layout = ({ subset, split }: Pick<Write, 'subset' | 'split'>) =>
  new HfDatasetLayout(subset === undefined ? { split } : { subset, split });

const write = (next: Write, folder: string) => {
  const { graded, ids } = next;
  const parts = {
    corpus: new MemoryCorpus(new Map([['6106', { title: 'Pool', text: 'x' }]])),
    queries: new Map(ids.map((id) => [id, `text ${id}`])),
    ignoreIdenticalIds: false,
  };
  const grades = () =>
    new Qrels(new Map(ids.map((id) => [id, new Map([['6106', 1]])])));
  return layout(next).write(
    graded
      ? new TestCollection({ ...parts, qrels: grades() })
      : new Topics(parts),
    folder,
  );
};

// What a folder holds before the write under test, and which version wrote it.
type Held = { readonly earlier: boolean; readonly writes: readonly Write[] };

const parquet = (
  columns: Readonly<Record<string, readonly string[] | readonly bigint[]>>,
) =>
  new Uint8Array(
    parquetWriteBuffer({
      columnData: Object.entries(columns).map(([name, data]) => ({
        name,
        data: [...data],
        type: name === 'score' ? ('INT64' as const) : ('STRING' as const),
      })),
    }),
  );
const CORPUS = parquet({ _id: ['6106'], title: ['Pool'], text: ['x'] });
const queryRows = (...ids: readonly string[]) =>
  parquet({ _id: ids, text: ids.map((id) => `text ${id}`) });
const gradeRows = (...ids: readonly string[]) =>
  parquet({
    'query-id': ids,
    'corpus-id': ids.map(() => '6106'),
    score: ids.map(() => 1n),
  });

// The files of a version before ranking ADR 0027: the queries of every split
// go to the file that a read of the split takes, and topics leave no qrels.
const earlierFiles = (text: string, writes: readonly Write[]) => {
  let card = DatasetCard.parse('README.md', text).withSplit(
    'corpus',
    'corpus',
    'corpus.parquet',
  );
  if (card.config('queries') === undefined)
    card = card.withSplit('queries', 'queries', 'queries.parquet');
  const { dataDir = '', patterns } = card.config('queries') ?? {};
  const [only = []] = patterns?.values() ?? [];
  const shared = new Map<string, string[]>();
  const files: Record<string, string | Uint8Array> = {
    'corpus.parquet': CORPUS,
  };
  for (const { split, graded, ids } of writes) {
    const [path = ''] = patterns?.get(split) ?? only;
    const file = posix.join(dataDir, path);
    shared.set(file, [...(shared.get(file) ?? []), ...ids]);
    if (!graded) continue;
    card = card.withSplit('default', split, `qrels/${split}.parquet`);
    files[`qrels/${split}.parquet`] = gradeRows(...ids);
  }
  for (const [file, ids] of shared) files[file] = queryRows(...ids);
  return { ...files, 'README.md': card.toString() };
};

const arrange = async (card: string | undefined, { earlier, writes }: Held) => {
  const folder = await new TemporaryFiles().directory('queries-', {
    files: earlier
      ? earlierFiles(card ?? '', writes)
      : card === undefined
        ? {}
        : { 'README.md': card },
  });
  if (!earlier) for (const each of writes) await write(each, folder.path);
  return folder;
};

// The splits of the queries config, each with its file below the data_dir.
const namedFiles = async (folder: string) => {
  const text = await readFile(join(folder, 'README.md'), 'utf8');
  const config = DatasetCard.parse('README.md', text).config('queries');
  return Object.fromEntries(
    [...(config?.patterns ?? [])].map(([split, [path]]) => [
      split,
      posix.join(config?.dataDir ?? '', path),
    ]),
  );
};

// The files of queries, each with its count of rows.
const queriesFiles = async (folder: string) => {
  const names = (await readdir(folder, { recursive: true })).filter(
    (name) =>
      name.endsWith('.parquet') &&
      name !== 'corpus.parquet' &&
      !name.startsWith('qrels'),
  );
  return new Map(
    await Promise.all(
      names.toSorted().map(async (name) => {
        const { buffer } = await readFile(join(folder, name));
        return [name, Number(parquetMetadata(buffer).num_rows)] as const;
      }),
    ),
  );
};

// Each folder, and each file with its bytes.
const everyFile = async (folder: string) => {
  const entries = await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  });
  return new Map(
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return [
          path,
          entry.isFile() ? await readFile(path, 'base64') : 'a folder',
        ] as const;
      }),
    ),
  );
};

// The ids that readTopics gives for each split, none when it refuses.
const readIds = async (folder: string) => {
  const read = async (split: Split): Promise<readonly string[]> => {
    try {
      const { queries } = await layout({ split }).readTopics(
        new DirFileSystem(folder),
      );
      return [...queries.keys()];
    } catch (error) {
      if (error instanceof RefusedDataError) return [];
      throw error;
    }
  };
  return {
    dev: await read('dev'),
    test: await read('test'),
    train: await read('train'),
  };
};

/**
 * - ok: each split reads what it wrote, and no topics of another split.
 * - waits: the card names a file that nobody has written yet, so a read refuses.
 * - refused: a RangeError that changes nothing.
 * - lost: a split no longer reads a query that it wrote.
 * - mixed: a split that has queries of its own reads topics of another split
 *   that it did not read before.
 */
type Outcome = 'ok' | 'waits' | 'refused' | 'lost' | 'mixed';

const outcome = async (
  card: string | undefined,
  held: Held,
  next: Write,
): Promise<Outcome> => {
  await using folder = await arrange(card, held);
  const files = await everyFile(folder.path);
  const before = await readIds(folder.path);
  const refusal = await write(next, folder.path).then(
    () => undefined,
    (error: unknown) => error,
  );
  if (refusal !== undefined) {
    assert.deepEqual(await everyFile(folder.path), files);
    assert.ok(refusal instanceof RangeError);
    return 'refused';
  }

  const rows = await queriesFiles(folder.path);
  assert.ok(!rows.values().some((count) => count === 0), 'a file with no rows');
  const named = Object.values(await namedFiles(folder.path));
  if (named.some((file) => !rows.has(file))) return 'waits';
  const after: Partial<Record<Target, readonly string[]>> = await readIds(
    folder.path,
  );
  const old: Partial<Record<Target, readonly string[]>> = before;
  // The last write of a split has its qrels, so a query that only an earlier
  // one judged is of no split any more.
  const written = [...held.writes, next].filter(
    ({ split, graded }, index, writes) =>
      !writes
        .slice(index + 1)
        .some((later) => later.split === split && later.graded && graded),
  );
  if (
    written.some(({ split, ids }) =>
      ids.some((id) => !after[split]?.includes(id)),
    )
  )
    return 'lost';
  const mixed = written
    .filter(({ graded }) => !graded)
    .some(({ split, ids }) =>
      written.some(
        ({ split: other }) =>
          other !== split &&
          ids.some(
            (id) => after[other]?.includes(id) && !old[other]?.includes(id),
          ),
      ),
    );
  return mixed ? 'mixed' : 'ok';
};

const configs = (yaml: string) => `---\nconfigs:\n${yaml}---\n`;
const queriesConfig = (splits: Readonly<Record<string, string>>, keys = '') =>
  configs(
    `- config_name: queries\n${keys}  data_files:\n${Object.entries(splits)
      .map(([split, path]) => `  - split: ${split}\n    path: ${path}\n`)
      .join('')}`,
  );

const FOLDERS = {
  'no files yet': { earlier: false, writes: [] },
  'the topics of dev and test that an earlier version wrote': {
    earlier: true,
    writes: [topics('dev', 'q1'), topics('test', 'q2')],
  },
  'the topics of dev and test': {
    earlier: false,
    writes: [topics('dev', 'q1'), topics('test', 'q2')],
  },
  'the test collections of dev and test that an earlier version wrote': {
    earlier: true,
    writes: [collection('dev', 'g1'), collection('test', 'g2')],
  },
  'the test collections of dev and test': {
    earlier: false,
    writes: [collection('dev', 'g1'), collection('test', 'g2')],
  },
  'a test collection of dev, written again with another query': {
    earlier: false,
    writes: [collection('dev', 'g1'), collection('dev', 'g3')],
  },
} as const satisfies Readonly<Record<string, Held>>;

type Outcomes = Readonly<Record<'dev' | 'test' | 'train' | 'graded', Outcome>>;

const each = (same: Outcome, others: Partial<Outcomes> = {}): Outcomes => ({
  dev: same,
  test: same,
  train: same,
  graded: same,
  ...others,
});

const REFUSED = each('refused');
// What a card that names one shared file, or none, gives in each folder.
const SHARED = {
  'no files yet': each('ok'),
  'the topics of dev and test that an earlier version wrote': REFUSED,
  'the topics of dev and test': each('ok'),
  'the test collections of dev and test that an earlier version wrote':
    each('ok'),
  'the test collections of dev and test': each('ok'),
} satisfies Partial<Readonly<Record<keyof typeof FOLDERS, Outcomes>>>;

const MATRIX: readonly {
  readonly card: string;
  readonly text: string | undefined;
  readonly outcomes: Partial<Readonly<Record<keyof typeof FOLDERS, Outcomes>>>;
}[] = [
  { card: 'is not there', text: undefined, outcomes: SHARED },
  { card: 'has no front matter', text: '# Queries\n', outcomes: SHARED },
  {
    card: 'names no queries',
    text: configs('- config_name: extra\n  data_files: extra.jsonl\n'),
    outcomes: SHARED,
  },
  {
    card: 'names queries.parquet with no split',
    text: configs('- config_name: queries\n  data_files: queries.parquet\n'),
    outcomes: SHARED,
  },
  {
    card: 'names queries.parquet with no split, below a data_dir',
    text: configs(
      '- config_name: queries\n  data_dir: v1\n  data_files: queries.parquet\n',
    ),
    outcomes: SHARED,
  },
  {
    card: 'names queries.parquet for the split queries',
    text: queriesConfig({ queries: 'queries.parquet' }),
    outcomes: SHARED,
  },
  {
    card: 'names gold/dev.parquet for dev alone',
    text: queriesConfig({ dev: 'gold/dev.parquet' }),
    outcomes: SHARED,
  },
  {
    card: 'names queries/dev.parquet for dev alone',
    text: queriesConfig({ dev: 'queries/dev.parquet' }),
    outcomes: {
      'no files yet': each('refused', { dev: 'ok' }),
      // The limit of ADR 0027: such a folder looks like one of dev alone.
      'the topics of dev and test that an earlier version wrote': each('lost', {
        dev: 'mixed',
      }),
      'the topics of dev and test': each('ok'),
      'the test collections of dev and test that an earlier version wrote':
        each('ok', { dev: 'refused' }),
      'the test collections of dev and test': each('ok'),
      'a test collection of dev, written again with another query': each('ok'),
    },
  },
  {
    card: 'names a file of its own for dev and for test',
    text: queriesConfig({ dev: 'gold/dev.parquet', test: 'gold/test.parquet' }),
    outcomes: {
      'no files yet': each('waits', { train: 'refused' }),
      'the topics of dev and test that an earlier version wrote': each('ok'),
      'the topics of dev and test': each('ok'),
      'the test collections of dev and test that an earlier version wrote':
        each('ok'),
      'the test collections of dev and test': each('ok'),
      'a test collection of dev, written again with another query': each('ok', {
        dev: 'waits',
        train: 'refused',
      }),
    },
  },
  {
    card: 'names queries.parquet for dev and for test',
    text: queriesConfig({ dev: 'queries.parquet', test: 'queries.parquet' }),
    outcomes: {
      ...SHARED,
      'no files yet': each('ok', { train: 'refused' }),
      // Dev and test stay as the earlier version left them.
      'the topics of dev and test that an earlier version wrote': each(
        'refused',
        { train: 'ok' },
      ),
    },
  },
  {
    card: 'names the files of two other splits',
    text: queriesConfig({ a: 'a.parquet', b: 'b.parquet' }),
    outcomes: { 'no files yet': REFUSED },
  },
  {
    card: 'names queries.parquet for the split queries and queries/dev.parquet for dev',
    text: queriesConfig({
      queries: 'queries.parquet',
      dev: 'queries/dev.parquet',
    }),
    outcomes: { 'no files yet': REFUSED },
  },
  {
    card: 'names a glob',
    text: queriesConfig({ dev: 'queries/dev-*.parquet' }),
    outcomes: { 'no files yet': REFUSED },
  },
  {
    card: 'names no data_files for the queries',
    text: configs('- config_name: queries\n'),
    outcomes: { 'no files yet': REFUSED },
  },
];

void test.each(
  MATRIX.flatMap(({ card, text, outcomes }) =>
    Object.entries(FOLDERS).flatMap(([folder, held]) => {
      const expected = new Map(Object.entries(outcomes)).get(folder);
      return expected === undefined
        ? []
        : [{ card, text, folder, held, expected }];
    }),
  ),
  ({ card, text, folder, held, expected }) =>
    test(`write to a folder whose card ${card} and that holds ${folder}: topics of dev ${expected.dev}, of test ${expected.test}, of train ${expected.train}, a test collection of test ${expected.graded}`, async () => {
      const actual = {
        dev: await outcome(text, held, topics('dev', 'q8')),
        test: await outcome(text, held, topics('test', 'q9')),
        train: await outcome(text, held, topics('train', 'q7')),
        graded: await outcome(text, held, collection('test', 'g2', 'g9')),
      };

      assert.deepEqual(actual, expected);
    }),
);

const GRADED = [collection('dev', 'g1'), collection('test', 'g2')];

void test.each(
  [
    {
      name: 'topics of test, with a card that names the missing queries.parquet with no split, name the file of test alone',
      text: configs('- config_name: queries\n  data_files: queries.parquet\n'),
      writes: [topics('test', 'q9')],
      named: [['test', 'queries/test.parquet']],
      files: { 'queries/test.parquet': 1 },
    },
    {
      name: 'topics of test, with a card that names the missing queries.parquet below a data_dir, name the file of test below it',
      text: configs(
        '- config_name: queries\n  data_dir: v1\n  data_files: queries.parquet\n',
      ),
      writes: [topics('test', 'q9')],
      named: [['test', 'v1/queries/test.parquet']],
      files: { 'v1/queries/test.parquet': 1 },
    },
    {
      name: 'topics of test, with a card that names the missing queries.parquet for dev and for test, name the file of test alone',
      text: queriesConfig({ dev: 'queries.parquet', test: 'queries.parquet' }),
      writes: [topics('test', 'q9')],
      named: [['test', 'queries/test.parquet']],
      files: { 'queries/test.parquet': 1 },
    },
    {
      name: 'topics of dev, with a card whose only split is dev at gold/dev.parquet, name queries/dev.parquet',
      text: queriesConfig({ dev: 'gold/dev.parquet' }),
      writes: [topics('dev', 'q8')],
      named: [['dev', 'queries/dev.parquet']],
      files: { 'queries/dev.parquet': 1 },
    },
    {
      name: 'a test collection of test, with a card whose only split is dev at gold/dev.parquet, joins that file',
      text: queriesConfig({ dev: 'gold/dev.parquet' }),
      writes: GRADED,
      named: [['dev', 'gold/dev.parquet']],
      files: { 'gold/dev.parquet': 2 },
    },
    {
      name: 'a test collection of test, with a card whose only split is dev at queries/dev.parquet, gets its own file',
      text: queriesConfig({ dev: 'queries/dev.parquet' }),
      writes: GRADED,
      named: [
        ['dev', 'queries/dev.parquet'],
        ['test', 'queries/test.parquet'],
      ],
      files: { 'queries/dev.parquet': 1, 'queries/test.parquet': 1 },
    },
    {
      name: 'topics of dev, with a card that names a file for dev and a file for test, take the file of dev',
      text: queriesConfig({
        dev: 'gold/dev.parquet',
        test: 'gold/test.parquet',
      }),
      writes: [topics('dev', 'q8')],
      named: [
        ['dev', 'gold/dev.parquet'],
        ['test', 'gold/test.parquet'],
      ],
      files: { 'gold/dev.parquet': 1 },
    },
    {
      name: 'topics of train beside graded dev and test keep queries.parquet for all splits, dev and test, since train was only the name of the file',
      text: configs('- config_name: queries\n  data_files: queries.parquet\n'),
      writes: [...GRADED, topics('train', 'q7')],
      named: [
        ['queries', 'queries.parquet'],
        ['dev', 'queries.parquet'],
        ['test', 'queries.parquet'],
        ['train', 'queries/train.parquet'],
      ],
      files: { 'queries.parquet': 2, 'queries/train.parquet': 1 },
    },
    {
      name: 'topics of dev, with a card that names the missing queries.parquet for dev and test and another file for train, keep the file of train',
      text: queriesConfig({
        dev: 'queries.parquet',
        test: 'queries.parquet',
        train: 'gold/train.parquet',
      }),
      writes: [topics('dev', 'q8')],
      named: [
        ['train', 'gold/train.parquet'],
        ['dev', 'queries/dev.parquet'],
      ],
      files: { 'queries/dev.parquet': 1 },
    },
    {
      name: 'topics of dev beside graded dev, test and train, where the card gives train a file with a query of dev, keep the file of train',
      text: queriesConfig({
        dev: 'queries.parquet',
        test: 'queries.parquet',
        train: 'gold/train.parquet',
      }),
      writes: [...GRADED, collection('train', 'g1'), topics('dev', 'q8')],
      named: [
        ['queries', 'queries.parquet'],
        ['test', 'queries.parquet'],
        ['train', 'gold/train.parquet'],
        ['dev', 'queries/dev.parquet'],
      ],
      files: {
        'gold/train.parquet': 1,
        'queries.parquet': 2,
        'queries/dev.parquet': 2,
      },
    },
    {
      name: 'topics of train beside graded dev do not name test, whose qrels file nobody has written',
      text: configs(
        '- config_name: default\n  data_files:\n  - split: dev\n    path: qrels/dev.parquet\n  - split: test\n    path: qrels/test.parquet\n',
      ),
      writes: [collection('dev', 'g1'), topics('train', 'q7')],
      named: [
        ['queries', 'queries.parquet'],
        ['dev', 'queries.parquet'],
        ['train', 'queries/train.parquet'],
      ],
      files: { 'queries.parquet': 1, 'queries/train.parquet': 1 },
    },
    {
      name: 'topics of dev beside the shared file of another subset name only the file of dev',
      text: undefined,
      writes: [
        { ...collection('dev', 'g1'), subset: 'a' },
        topics('dev', 'q8'),
      ],
      named: [['dev', 'queries/dev.parquet']],
      files: { 'queries.parquet': 1, 'queries/dev.parquet': 1 },
    },
    {
      name: 'topics of dev beside graded dev and test take the graded queries of dev along, and leave the shared file and its split queries',
      text: undefined,
      writes: [...GRADED, topics('dev', 'q8')],
      named: [
        ['queries', 'queries.parquet'],
        ['test', 'queries.parquet'],
        ['dev', 'queries/dev.parquet'],
      ],
      files: { 'queries.parquet': 2, 'queries/dev.parquet': 2 },
    },
  ],
  ({ name, text, writes, named, files }) =>
    test(`write: ${name}`, async () => {
      // Arrange
      await using folder = await arrange(text, { earlier: false, writes: [] });

      // Act
      for (const next of writes) await write(next, folder.path);

      // Assert
      assert.deepEqual(Object.entries(await namedFiles(folder.path)), named);
      assert.deepEqual(
        Object.fromEntries(await queriesFiles(folder.path)),
        files,
      );
    }),
);

// The old folder that looks like one of dev alone, so write cannot refuse it
// (ADR 0027).
void test.each(
  [
    {
      name: 'topics of test go to a file of their own, and the old queries of test stay with dev',
      held: [topics('dev', 'q1'), topics('test', 'q2')],
      next: topics('test', 'q9'),
      read: { dev: ['q1', 'q2'], test: ['q9'], train: [] },
    },
    {
      name: 'topics of dev join it, and a read of test still takes that only split',
      held: [topics('dev', 'q1'), topics('test', 'q2')],
      next: topics('dev', 'q8'),
      read: {
        dev: ['q1', 'q2', 'q8'],
        test: ['q1', 'q2', 'q8'],
        train: ['q1', 'q2', 'q8'],
      },
    },
    {
      name: 'topics of train go to a file of their own, and a read of test finds no split',
      held: [topics('dev', 'q1'), topics('test', 'q2')],
      next: topics('train', 'q7'),
      read: { dev: ['q1', 'q2'], test: [], train: ['q7'] },
    },
    {
      name: 'a test collection of test goes to a file of its own, and the old queries of test stay with dev',
      held: [topics('dev', 'q1'), topics('test', 'q2')],
      next: collection('test', 'g9'),
      read: { dev: ['q1', 'q2'], test: ['g9'], train: [] },
    },
  ],
  ({ name, held, next, read }) =>
    test(`write to a folder where an earlier version put the queries of dev and test into queries/dev.parquet, the only file that the card names, is accepted: ${name}`, async () => {
      // Arrange
      await using folder = await arrange(
        queriesConfig({ dev: 'queries/dev.parquet' }),
        { earlier: true, writes: held },
      );

      // Act
      await write(next, folder.path);

      // Assert
      assert.deepEqual(await readIds(folder.path), read);
    }),
);

const sharedPath = (config: string, path: string) =>
  `- config_name: ${config}\n  data_files: ${path}\n`;
const splitPaths = (
  config: string,
  splits: Readonly<Record<string, string>>,
  keys = '',
) =>
  `- config_name: ${config}\n${keys}  data_files:\n${Object.entries(splits)
    .map(([split, path]) => `  - split: ${split}\n    path: ${path}\n`)
    .join('')}`;
const inSubset = (subset: string, next: Write): Write => ({ ...next, subset });

// What a split reads after the writes: every query that it wrote, by
// readTopics, and those that its last qrels judge, by read.
type Reads = readonly (readonly [
  Pick<Write, 'subset' | 'split'>,
  { readonly topics?: readonly string[]; readonly graded?: readonly string[] },
])[];

const reads = async (expected: Reads, folder: string) => {
  const fileSystem = new DirFileSystem(folder);
  const found: Reads[number][] = [];
  for (const [target, { topics: ids, graded }] of expected) {
    const read = layout(target);
    found.push([
      target,
      {
        ...(ids && {
          topics: [...(await read.readTopics(fileSystem)).queries.keys()],
        }),
        ...(graded && {
          graded: [...(await read.read(fileSystem)).queries.keys()],
        }),
      },
    ]);
  }
  return found;
};

void test.each(
  [
    {
      name: 'a folder that is not there',
      card: null,
      writes: [topics('dev', 'q1'), collection('test', 'g2')],
      expected: [
        [{ split: 'dev' }, { topics: ['q1'] }],
        [{ split: 'test' }, { topics: ['g2'], graded: ['g2'] }],
      ],
    },
    {
      name: 'a card that names a file of its own for each split of two subsets before the first write',
      card: configs(
        splitPaths('a-queries', {
          dev: 'queries/a/dev.parquet',
          test: 'queries/a/test.parquet',
        }) +
          splitPaths('b-queries', {
            dev: 'queries/b/dev.parquet',
            test: 'queries/b/test.parquet',
          }),
      ),
      writes: [
        inSubset('a', topics('dev', 'q1')),
        inSubset('a', topics('test', 'q2')),
        inSubset('b', collection('dev', 'g3')),
        inSubset('b', collection('test', 'g4')),
      ],
      expected: [
        [{ subset: 'a', split: 'dev' }, { topics: ['q1'] }],
        [{ subset: 'a', split: 'test' }, { topics: ['q2'] }],
        [
          { subset: 'b', split: 'dev' },
          { topics: ['g3'], graded: ['g3'] },
        ],
        [
          { subset: 'b', split: 'test' },
          { topics: ['g4'], graded: ['g4'] },
        ],
      ],
    },
    {
      name: 'a card with the config query, which a reader takes before queries',
      card: configs(sharedPath('query', 'queries.parquet')),
      writes: [collection('dev', 'g1'), topics('test', 'q2')],
      expected: [
        [{ split: 'dev' }, { graded: ['g1'] }],
        [{ split: 'test' }, { topics: ['q2'] }],
      ],
    },
    {
      name: 'a card that names a hidden file for every split',
      card: configs(sharedPath('queries', '.queries.parquet')),
      writes: [collection('dev', 'g1'), collection('test', 'g2')],
      expected: [
        [{ split: 'dev' }, { topics: ['g1', 'g2'], graded: ['g1'] }],
        [{ split: 'test' }, { topics: ['g1', 'g2'], graded: ['g2'] }],
      ],
    },
    {
      name: 'a hidden data_dir, with a second write of the topics of a split',
      card: configs(
        splitPaths(
          'queries',
          { dev: 'queries/dev.parquet', test: 'queries/test.parquet' },
          '  data_dir: .v1\n',
        ),
      ),
      writes: [topics('dev', 'q1'), topics('test', 'q2'), topics('dev', 'q3')],
      expected: [
        [{ split: 'dev' }, { topics: ['q1', 'q3'] }],
        [{ split: 'test' }, { topics: ['q2'] }],
      ],
    },
    {
      name: 'a subset whose name starts with a dot, with a second write of the topics of a split',
      card: undefined,
      writes: [
        inSubset('.a', topics('dev', 'q1')),
        inSubset('.a', topics('dev', 'q2')),
        inSubset('.a', collection('test', 'g3')),
      ],
      expected: [
        [{ subset: '.a', split: 'dev' }, { topics: ['q1', 'q2'] }],
        [
          { subset: '.a', split: 'test' },
          { topics: ['g3'], graded: ['g3'] },
        ],
      ],
    },
    {
      name: 'two subsets with one queries file, where each split leaves it',
      card: configs(
        splitPaths('a-queries', { dev: 'gold/q.parquet' }) +
          splitPaths('b-queries', { dev: 'gold/q.parquet' }),
      ),
      writes: [
        inSubset('a', collection('dev', 'g1')),
        inSubset('b', collection('dev', 'g2')),
        inSubset('a', topics('dev', 'q3')),
        inSubset('b', topics('dev', 'q4')),
      ],
      expected: [
        [
          { subset: 'a', split: 'dev' },
          { topics: ['g1', 'q3'], graded: ['g1'] },
        ],
        [
          { subset: 'b', split: 'dev' },
          { topics: ['g2', 'q4'], graded: ['g2'] },
        ],
      ],
    },
    {
      name: 'a test collection of a subset beside the shared file of another',
      card: undefined,
      writes: [
        inSubset('a', collection('dev', 'g1')),
        inSubset('b', collection('dev', 'g2')),
        inSubset('a', topics('test', 'q3')),
      ],
      expected: [
        [{ subset: 'a', split: 'dev' }, { graded: ['g1'] }],
        [{ subset: 'b', split: 'dev' }, { graded: ['g2'] }],
        [{ subset: 'a', split: 'test' }, { topics: ['q3'] }],
      ],
    },
    {
      name: 'a split in a file of its own that gets a test collection and then another one',
      card: undefined,
      writes: [
        topics('dev', 'q1'),
        collection('dev', 'g2'),
        collection('dev', 'g3'),
      ],
      expected: [
        [{ split: 'dev' }, { topics: ['q1', 'g2', 'g3'], graded: ['g3'] }],
      ],
    },
    {
      name: 'dev as the only name of a shared file, which test leaves before dev has a query',
      card: queriesConfig({ dev: 'gold/dev.parquet' }),
      writes: [
        collection('test', 'g1'),
        topics('test', 'q2'),
        topics('dev', 'q3'),
      ],
      expected: [
        [{ split: 'test' }, { topics: ['g1', 'q2'], graded: ['g1'] }],
        [{ split: 'dev' }, { topics: ['q3'] }],
      ],
    },
    {
      name: 'a shared file with no split, which dev leaves before train has a query',
      card: configs(sharedPath('queries', 'queries.parquet')),
      writes: [
        collection('dev', 'g1'),
        topics('dev', 'q2'),
        topics('train', 'q3'),
      ],
      expected: [
        [{ split: 'dev' }, { topics: ['g1', 'q2'], graded: ['g1'] }],
        [{ split: 'train' }, { topics: ['q3'] }],
      ],
    },
    {
      name: 'dev and test at one file, which test leaves before dev has a query',
      card: queriesConfig({ dev: 'queries.parquet', test: 'queries.parquet' }),
      writes: [
        collection('test', 'g1'),
        topics('test', 'q2'),
        topics('dev', 'q3'),
      ],
      expected: [
        [{ split: 'test' }, { topics: ['g1', 'q2'], graded: ['g1'] }],
        [{ split: 'dev' }, { topics: ['q3'] }],
      ],
    },
    {
      name: 'the grades of dev in a file that the card names, and those of test in one that is not there yet',
      card: configs(
        splitPaths('default', {
          dev: 'qrels/dev.parquet',
          test: 'qrels/test.parquet',
        }),
      ),
      writes: [collection('dev', 'g1'), topics('train', 'q2')],
      expected: [[{ split: 'train' }, { topics: ['q2'] }]],
    },
    {
      name: 'the file of dev beside the grades of test, whose queries nobody has written yet',
      card: configs(
        splitPaths('queries', { dev: 'queries/dev.parquet' }) +
          splitPaths('default', { test: 'qrels/test.parquet' }),
      ),
      files: {
        'queries/dev.parquet': queryRows('q1'),
        'qrels/test.parquet': gradeRows('g9'),
      },
      writes: [topics('dev', 'q2')],
      expected: [[{ split: 'dev' }, { topics: ['q1', 'q2'] }]],
    },
  ] satisfies readonly {
    readonly name: string;
    readonly card: string | undefined | null;
    readonly files?: Readonly<Record<string, Uint8Array>>;
    readonly writes: readonly Write[];
    readonly expected: Reads;
  }[],
  ({ name, card, files, writes, expected }) =>
    test(`write supports ${name}, and each split reads its own queries`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('queries-', {
        files: {
          ...files,
          ...(typeof card === 'string' && { 'README.md': card }),
        },
      });
      if (card === null) await rm(folder.path, { recursive: true });

      // Act
      for (const next of writes) await write(next, folder.path);

      // Assert
      assert.deepEqual(await reads(expected, folder.path), expected);
    }),
);

void test('write into a folder where each file is a symbolic link to a file outside, as in a hub cache snapshot, replaces the links, and leaves the files outside as they were', async () => {
  // Arrange
  await using folder = await arrange(undefined, {
    earlier: false,
    writes: [collection('dev', 'g1')],
  });
  await using blobs = await new TemporaryFiles().directory('blobs-');
  for (const [index, name] of [
    'README.md',
    'corpus.parquet',
    'queries.parquet',
    'qrels/dev.parquet',
  ].entries()) {
    const blob = join(blobs.path, String(index));
    await rename(join(folder.path, name), blob);
    await symlink(blob, join(folder.path, name));
  }
  const before = await everyFile(blobs.path);
  const expected: Reads = [
    [{ split: 'dev' }, { topics: ['g1', 'g2'], graded: ['g1'] }],
    [{ split: 'test' }, { topics: ['g1', 'g2'], graded: ['g2'] }],
  ];

  // Act
  await write(collection('test', 'g2'), folder.path);

  // Assert
  assert.deepEqual(await reads(expected, folder.path), expected);
  assert.deepEqual(await everyFile(blobs.path), before);
});

void test.each(
  [
    { name: 'a loop of links', links: { a: 'b', b: 'a' } },
    {
      name: 'a link to a path below a file',
      links: { a: 'README.md/dev.parquet' },
    },
    {
      name: 'a link to a name that is too long for a file',
      links: { a: 'x'.repeat(300) },
    },
    { name: 'a link to a file that is not there', links: { a: 'gone' } },
  ],
  ({ name, links }) =>
    test(`write into a folder with ${name}, which the dataset does not use, puts the queries there and leaves the link`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('unrelated-', {
        files: { 'README.md': '# Pets\n' },
      });
      for (const [link, target] of Object.entries(links))
        await symlink(target, join(folder.path, link));
      const expected: Reads = [[{ split: 'dev' }, { topics: ['q1'] }]];

      // Act
      await write(topics('dev', 'q1'), folder.path);

      // Assert
      assert.deepEqual(await reads(expected, folder.path), expected);
      for (const [link, target] of Object.entries(links))
        assert.equal(await readlink(join(folder.path, link)), target);
    }),
);

void test('write of topics that leave a shared file names it for each graded split with a query there, and not for one whose queries are missing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('queries-', {
    files: {
      'README.md': configs(
        sharedPath('queries', 'queries.parquet') +
          splitPaths('default', {
            dev: 'qrels/dev.parquet',
            test: 'qrels/test.parquet',
          }),
      ),
      'queries.parquet': queryRows('g1'),
      'qrels/dev.parquet': gradeRows('g1'),
      'qrels/test.parquet': gradeRows('g9'),
    },
  });

  // Act
  await write(topics('validation', 'q2'), folder.path);

  // Assert
  assert.deepEqual(await namedFiles(folder.path), {
    queries: 'queries.parquet',
    train: 'queries.parquet',
    dev: 'queries.parquet',
    validation: 'queries/validation.parquet',
  });
});

const NEW_FOLDER = /Instead, write every split again, into a new folder$/;
const NAMED_FIRST =
  /Instead, write into a new folder, or name a file of its own for each split in the card before the first write \(DatasetCard\.withSplit\)$/;

const OTHER_NAME =
  /Instead, give the split or the subset another name, or write into a new folder$/;

type Refused = {
  readonly name: string;
  readonly files: Readonly<Record<string, string | Uint8Array>>;
  readonly writes: readonly Write[];
  readonly next: Write;
  readonly fault: RegExp;
  readonly instead: RegExp;
};

const REFUSED_SHAPES: readonly Refused[] = [
  {
    name: 'a card that gives the path of the split to another of several splits',
    files: {
      'README.md': queriesConfig({
        train: 'queries/train.parquet',
        validation: 'queries/dev.parquet',
      }),
    },
    writes: [topics('train', 'q1'), topics('validation', 'q2')],
    next: topics('dev', 'q3'),
    fault:
      /: queries\/dev\.parquet, where this write puts rows, is also the file of the split "validation" of the config "queries"\./,
    instead: NAMED_FIRST,
  },
  {
    name: 'a card that gives the path of the split to another one, the only one of the config',
    files: { 'README.md': queriesConfig({ dev: 'queries/test.parquet' }) },
    writes: [collection('dev', 'g1')],
    next: topics('test', 'q2'),
    fault:
      /: queries\/test\.parquet, .* is also the file of the split "queries"/,
    instead: NAMED_FIRST,
  },
  {
    name: 'a card that gives the path of the split to a split of another subset',
    files: {
      'README.md': configs(
        splitPaths('a-queries', {
          dev: 'queries/dev.parquet',
          test: 'queries/test.parquet',
        }),
      ),
    },
    writes: [
      inSubset('a', topics('dev', 'q1')),
      inSubset('a', topics('test', 'q2')),
    ],
    next: topics('test', 'q3'),
    fault:
      /: queries\/test\.parquet, .* is also the file of the split "test" of the config "a-queries"\./,
    instead: NAMED_FIRST,
  },
  {
    name: 'a card with a glob of another subset over the path of the split',
    files: {
      'README.md': configs(
        splitPaths('a-queries', {
          train: 'queries/*.parquet',
          dev: 'gold/dev.parquet',
        }),
      ),
      'queries/old.parquet': queryRows('q0'),
      'gold/dev.parquet': queryRows('q1'),
    },
    writes: [],
    next: topics('dev', 'q2'),
    fault:
      /: queries\/dev\.parquet, .* is also the file of the split "train" of the config "a-queries"\./,
    instead: NAMED_FIRST,
  },
  {
    name: 'a card that gives the qrels path of the split to another split',
    files: {
      'README.md': configs(
        splitPaths('default', { dev: 'qrels/test.parquet' }),
      ),
      'qrels/test.parquet': gradeRows('g1'),
    },
    writes: [],
    next: collection('test', 'g2'),
    fault:
      /: qrels\/test\.parquet, .* is also the file of the split "dev" of the config "default"\./,
    instead: NAMED_FIRST,
  },
  {
    name: 'a card that gives the corpus file to a queries config',
    files: {
      'README.md': configs(sharedPath('a-queries', 'corpus.parquet')),
    },
    writes: [],
    next: topics('dev', 'q1'),
    fault:
      /: corpus\.parquet, .* is also the file of the split "train" of the config "a-queries"\./,
    instead: NAMED_FIRST,
  },
  {
    name: 'a card that gives queries.parquet to one of the splits of another subset',
    files: {
      'README.md': configs(
        splitPaths('a-queries', {
          dev: 'queries.parquet',
          test: 'gold/test.parquet',
        }),
      ),
    },
    writes: [inSubset('a', collection('dev', 'g1'))],
    next: collection('dev', 'g2'),
    fault:
      /: the card gives queries\.parquet, .*, to one split of another config alone\./,
    instead: NAMED_FIRST,
  },
  ...[
    { path: 'queries/dev.parquet', bytes: queryRows('q0'), graded: false },
    { path: 'queries.parquet', bytes: queryRows('g1'), graded: true },
    { path: 'corpus.parquet', bytes: CORPUS, graded: false },
    { path: 'qrels/dev.parquet', bytes: gradeRows('q0'), graded: true },
  ].map(({ path, bytes, graded }) => ({
    name: `${path}, which is there and which no card names`,
    files: { [path]: bytes },
    writes: [],
    next: graded ? collection('dev', 'g1') : topics('dev', 'q1'),
    fault: new RegExp(
      `: ${path.replaceAll('.', '\\.')} is there, and the card does not name it, so nothing says whose rows it holds\\.`,
    ),
    instead: NEW_FOLDER,
  })),
  {
    name: 'a split whose name differs from another one only in case',
    files: {},
    writes: [topics('dev', 'q1')],
    next: topics('Dev', 'q2'),
    fault:
      /: queries\/Dev\.parquet and queries\/dev\.parquet have one name in common on a disk that ignores case and Unicode forms, such as the one of macOS\./,
    instead: OTHER_NAME,
  },
  {
    name: 'a card with two splits whose names differ only in case, and with none of their files there',
    files: {
      'README.md': queriesConfig({
        Dev: 'queries/Dev.parquet',
        dev: 'queries/dev.parquet',
      }),
    },
    writes: [],
    next: topics('dev', 'q1'),
    fault: /: queries\/dev\.parquet and queries\/Dev\.parquet have one name/,
    instead: OTHER_NAME,
  },
  {
    name: 'a subset whose folder differs from that of another one only in case',
    files: {},
    writes: [inSubset('a', topics('dev', 'q1'))],
    next: inSubset('A', topics('test', 'q2')),
    fault: /: queries\/A\/test\.parquet and queries\/a have one name/,
    instead: OTHER_NAME,
  },
  {
    name: 'a subset whose name is that of another one in the other Unicode form',
    files: {},
    writes: [inSubset('\u00e9', topics('dev', 'q1'))],
    next: inSubset('e\u0301', topics('test', 'q2')),
    fault:
      /: queries\/e\u0301\/test\.parquet and queries\/\u00e9 have one name/,
    instead: OTHER_NAME,
  },
  {
    name: 'a folder whose name differs from that of the queries only in case',
    files: { 'Queries/note.txt': 'x' },
    writes: [],
    next: topics('dev', 'q1'),
    fault: /: queries\/dev\.parquet and Queries have one name/,
    instead: OTHER_NAME,
  },
  {
    name: 'a card whose paths of another subset differ only in case from the folder of this one, and with none of their files there',
    files: {
      'README.md': configs(
        splitPaths('A-queries', { dev: 'queries/A/dev.parquet' }),
      ),
    },
    writes: [],
    next: inSubset('a', topics('test', 'q1')),
    fault: /: queries\/a\/test\.parquet and queries\/A have one name/,
    instead: OTHER_NAME,
  },
  {
    name: 'a folder at the path of the queries file',
    files: { 'queries/dev.parquet/note.txt': 'x' },
    writes: [],
    next: topics('dev', 'q1'),
    fault:
      /: queries\/dev\.parquet is there, and the folder lists no file of that name: it is a folder or a special file, such as a named pipe, or it has the name in another case or Unicode form\./,
    instead: NEW_FOLDER,
  },
  {
    name: 'a file at the path of the folder of the queries',
    files: { queries: 'x' },
    writes: [],
    next: topics('dev', 'q1'),
    fault:
      /: queries\/dev\.parquet lies below queries, which is a symbolic link, a file or a special file, such as a named pipe, and a read of a dataset looks behind none of them\./,
    instead: NEW_FOLDER,
  },
  {
    name: 'a query that the shared file holds with another text, when the split would leave the file for a new folder',
    files: {
      'README.md': configs(
        sharedPath('a-queries', 'gold/q.parquet') +
          splitPaths('a-qrels', { dev: 'gold/g.parquet' }) +
          splitPaths('a-corpus', { corpus: 'queries/c/corpus.parquet' }),
      ),
      'gold/q.parquet': parquet({ _id: ['g1'], text: ['another text'] }),
      'gold/g.parquet': gradeRows('g1'),
    },
    writes: [],
    next: inSubset('a', topics('dev', 'g1')),
    fault:
      /: gold\/q\.parquet holds the row "g1" with other fields: other splits read it, so a write adds the rows that the file lacks and changes none\./,
    instead:
      /Instead, write the row with the fields that the file has, or write every split again, into a new folder$/,
  },
  ...[
    {
      name: 'the topics that an earlier version wrote, with a string at the path of dev',
      card: configs(sharedPath('queries', 'queries/dev.parquet')),
      path: 'queries/dev.parquet',
      split: 'dev' as const,
    },
    {
      name: 'the topics that an earlier version wrote, with dev alone at the path of test',
      card: queriesConfig({ dev: 'queries/test.parquet' }),
      path: 'queries/test.parquet',
      split: 'test' as const,
    },
  ].map(({ name, card, path, split }) => ({
    name,
    files: earlierFiles(card, [topics('dev', 'q1'), topics('test', 'q2')]),
    writes: [],
    next: topics(split, 'q3'),
    fault: new RegExp(
      `: ${path} holds the query "q1", which no qrels judge after this write, so nothing says which split it is of\\.`,
    ),
    instead: NEW_FOLDER,
  })),
  {
    name: 'a test collection in the shared file, written again without one of its queries',
    files: {},
    writes: [collection('dev', 'g1')],
    next: collection('dev', 'g2'),
    fault:
      /: queries\.parquet holds the query "g1", which no qrels judge after this write/,
    instead: NEW_FOLDER,
  },
  {
    name: 'grades of the split for a query that only the file of another split holds',
    files: {
      'README.md': configs(
        splitPaths('queries', {
          dev: 'gold/dev.parquet',
          test: 'gold/test.parquet',
        }) + splitPaths('default', { test: 'qrels/test.parquet' }),
      ),
      'gold/dev.parquet': queryRows('g1', 'g2'),
      'qrels/test.parquet': gradeRows('g2'),
    },
    writes: [],
    next: topics('test', 'q3'),
    fault:
      /: the qrels of the split "test" judge the query "g2", which gold\/test\.parquet would lack\./,
    instead: NEW_FOLDER,
  },
  {
    name: 'a shared queries file with no rows',
    files: {
      'README.md': queriesConfig({ queries: 'queries.parquet' }),
      'queries.parquet': queryRows(),
    },
    writes: [],
    next: topics('dev', 'q1'),
    fault: /: the card would no longer name queries\.parquet, which is there\./,
    instead: NEW_FOLDER,
  },
  {
    name: 'a card with another path for the qrels of the split',
    files: {
      'README.md': configs(splitPaths('default', { dev: 'g/dev.parquet' })),
      'g/dev.parquet': gradeRows('g1'),
    },
    writes: [],
    next: collection('dev', 'g1'),
    fault: /: the card would no longer name g\/dev\.parquet, which is there\./,
    instead: NEW_FOLDER,
  },
  {
    name: 'a second shared file in the card, which the split would leave to one other split',
    files: {
      'README.md': configs(
        splitPaths('queries', {
          queries: 'gold/all.parquet',
          dev: 'gold/two.parquet',
          test: 'gold/two.parquet',
        }) +
          splitPaths('default', {
            dev: 'qrels/dev.parquet',
            test: 'qrels/test.parquet',
          }),
      ),
      'gold/all.parquet': queryRows('g0'),
      'gold/two.parquet': queryRows('g1', 'g2'),
      'qrels/dev.parquet': gradeRows('g1'),
      'qrels/test.parquet': gradeRows('g2'),
    },
    writes: [],
    next: topics('test', 'q3'),
    fault:
      /: gold\/two\.parquet holds the queries of several splits, and the card would name it for one\./,
    instead: NEW_FOLDER,
  },
  {
    name: 'a card with the missing queries.parquet for the split queries beside a file of the split',
    files: {
      'README.md': queriesConfig({
        queries: 'queries.parquet',
        dev: 'queries/dev.parquet',
      }),
    },
    writes: [],
    next: topics('dev', 'q1'),
    fault:
      /: the config "queries" names queries\.parquet for the split "queries", which is not there, and no write would make it\./,
    instead:
      /Instead, leave the split "queries" out of the card, or write into a new folder$/,
  },
  {
    name: 'a card that names a missing queries file and not the split',
    files: { 'README.md': queriesConfig({ dev: 'queries/dev.parquet' }) },
    writes: [],
    next: topics('test', 'q1'),
    fault:
      /: the config "queries" names queries\/dev\.parquet, which is not there, and does not name the split "test"\./,
    instead: NAMED_FIRST,
  },
  {
    name: 'a card that names a missing qrels file and not the split',
    files: {
      'README.md': configs(
        splitPaths('default', { test: 'qrels/test.parquet' }),
      ),
    },
    writes: [],
    next: collection('dev', 'g1'),
    fault:
      /: the config "default" names qrels\/test\.parquet, which is not there, and does not name the split "dev"\./,
    instead: NAMED_FIRST,
  },
  ...[
    { name: 'a glob', path: 'queries/*.parquet' },
    { name: 'two paths', path: '[gold/a.parquet, gold/b.parquet]' },
    { name: 'a JSON Lines file', path: 'queries.jsonl' },
  ].map(({ name, path }) => ({
    name: `a card with ${name} for the queries of another split`,
    files: {
      'README.md': queriesConfig({ dev: 'gold/dev.parquet', test: path }),
      'gold/dev.parquet': queryRows('q0'),
    },
    writes: [],
    next: topics('dev', 'q1'),
    fault:
      /: The split "test" of the config "queries" names the paths \[.*\], and write adds rows to one parquet file \(\.parquet\)\./,
    instead: NAMED_FIRST,
  })),
  {
    name: 'a qrels config with no data_files, where the search of datasets finds no file',
    files: {
      'README.md': configs(
        '- config_name: default\n  data_dir: grades\n' +
          sharedPath('queries', 'queries.parquet'),
      ),
      'queries.parquet': queryRows('g1'),
    },
    writes: [],
    next: topics('test', 'q9'),
    fault:
      /: The config "default" names no data_files, and the search of datasets finds no data file\./,
    instead: NAMED_FIRST,
  },
  {
    name: 'a glob of another subset that matches only a file that is not there yet',
    files: {
      'README.md': configs(
        splitPaths('a-queries', { dev: 'gold/d*.parquet' }) +
          splitPaths('queries', {
            dev: 'gold/dev.parquet',
            test: 'gold/test.parquet',
          }),
      ),
    },
    writes: [],
    next: topics('test', 'q1'),
    fault:
      /: The split "dev" of the config "a-queries" names "gold\/d\*\.parquet", which matches no data file\./,
    instead: NAMED_FIRST,
  },
  {
    name: 'a config that datasets could no longer read with the new qrels file',
    files: {
      'README.md': configs('- config_name: b-qrels\n  data_dir: qrels/a\n'),
      'qrels/a/train.parquet': gradeRows('g1'),
    },
    writes: [],
    next: inSubset('a', collection('Dev', 'g2')),
    fault: /: The config "b-qrels" names no data_files, and the search/,
    instead: NAMED_FIRST,
  },
];

void test.each(
  REFUSED_SHAPES,
  ({ name, files, writes, next, fault, instead }) =>
    test(`write refuses ${name} with a RangeError that names the folder and says what to do, and changes nothing`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('refused-', {
        files,
      });
      for (const each of writes) await write(each, folder.path);
      const before = await everyFile(folder.path);

      // Act
      const refused = write(next, folder.path);

      // Assert
      await assert.rejects(refused, (error: unknown) => {
        assert.ok(error instanceof RangeError);
        assert.ok(
          error.message.startsWith(`write changed nothing in ${folder.path}: `),
          error.message,
        );
        assert.match(error.message, fault);
        assert.match(error.message, instead);
        return true;
      });
      assert.deepEqual(await everyFile(folder.path), before);
    }),
);

// The folder of the dataset is beside a folder that stands for another disk.
void test.each(
  [
    {
      name: 'a shared queries file behind a link to a folder',
      files: {
        'dataset/README.md': queriesConfig({ queries: 'data/q.parquet' }),
        'disk/q.parquet': queryRows('g1'),
      },
      links: { data: '../disk' },
      next: collection('test', 'g2'),
      fault:
        /: data\/q\.parquet lies below data, which is a symbolic link, a file or a special file, such as a named pipe, and a read of a dataset looks behind none of them\./,
    },
    {
      name: 'a shared queries file behind a link to a folder, which topics would leave',
      files: {
        'dataset/README.md': queriesConfig({ queries: 'data/q.parquet' }),
        'disk/q.parquet': queryRows('g1'),
      },
      links: { data: '../disk' },
      next: topics('dev', 'q2'),
      fault: /: data\/q\.parquet lies below data, which is a symbolic link/,
    },
    {
      name: 'an empty folder behind the link queries',
      files: { 'dataset/README.md': '# Pets\n' },
      links: { queries: '../disk' },
      next: topics('dev', 'q1'),
      fault: /: queries\/dev\.parquet lies below queries, which is a symbolic/,
    },
    {
      name: 'qrels behind a link to a folder, in a card with a queries file that the write does not need',
      files: {
        'dataset/README.md': configs(
          splitPaths('default', { test: 'old/test.parquet' }),
        ),
        'disk/test.parquet': gradeRows('g1'),
      },
      links: { old: '../disk' },
      next: topics('dev', 'q1'),
      fault: /: old\/test\.parquet lies below old, which is a symbolic link/,
    },
    {
      name: 'a folder of the subset that is a link to the folder of another one',
      files: {
        'dataset/README.md': configs(
          splitPaths('a-queries', { dev: 'queries/a/dev.parquet' }),
        ),
        'dataset/queries/a/dev.parquet': queryRows('q1'),
      },
      links: { 'queries/b': 'a' },
      next: inSubset('b', topics('dev', 'q2')),
      fault:
        /: queries\/b\/dev\.parquet lies below queries\/b, which is a symb/,
    },
    {
      name: 'a link to a file that is not there, at the path of the queries file',
      files: { 'dataset/README.md': '# Pets\n' },
      links: { 'queries/dev.parquet': '../../disk/gone.parquet' },
      next: topics('dev', 'q1'),
      fault:
        /: queries\/dev\.parquet is a symbolic link that leads to no file\./,
    },
    {
      name: 'a loop of links, at the path of the queries file',
      files: { 'dataset/README.md': '# Pets\n' },
      links: {
        'queries/dev.parquet': 'back.parquet',
        'queries/back.parquet': 'dev.parquet',
      },
      next: topics('dev', 'q1'),
      fault:
        /: queries\/dev\.parquet is a symbolic link that leads to no file\./,
    },
    {
      name: 'a link to a path below a file, at the path of the queries file',
      files: { 'dataset/README.md': '# Pets\n' },
      links: { 'queries/dev.parquet': '../README.md/dev.parquet' },
      next: topics('dev', 'q1'),
      fault:
        /: queries\/dev\.parquet is a symbolic link that leads to no file\./,
    },
    {
      name: 'a link to a name that is too long for a file, at the path of the queries file',
      files: { 'dataset/README.md': '# Pets\n' },
      links: { 'queries/dev.parquet': 'x'.repeat(300) },
      next: topics('dev', 'q1'),
      fault:
        /: queries\/dev\.parquet is a symbolic link that leads to no file\./,
    },
    {
      name: 'a link to a folder, at the path of the queries file',
      files: { 'dataset/README.md': '# Pets\n' },
      links: { 'queries/dev.parquet': '../../disk' },
      next: topics('dev', 'q1'),
      fault:
        /: queries\/dev\.parquet is a symbolic link that leads to no file\./,
    },
    {
      name: 'the file of another split that is a link to the file of this one, in a folder that is itself reached through a link',
      through: 'alias',
      files: {
        'dataset/README.md': queriesConfig({
          dev: 'queries/dev.parquet',
          test: 'queries/test.parquet',
        }),
        'dataset/queries/test.parquet': queryRows('q1'),
      },
      links: { 'queries/dev.parquet': 'test.parquet', '../alias': 'dataset' },
      next: topics('test', 'q2'),
      fault:
        /: queries\/dev\.parquet is a symbolic link to queries\/test\.parquet, where this write puts rows\./,
    },
    {
      name: 'the file of another split that is a link to the file of this one',
      files: {
        'dataset/README.md': queriesConfig({
          dev: 'queries/dev.parquet',
          test: 'queries/test.parquet',
        }),
        'dataset/queries/test.parquet': queryRows('q1'),
      },
      links: { 'queries/dev.parquet': 'test.parquet' },
      next: topics('test', 'q2'),
      fault:
        /: queries\/dev\.parquet is a symbolic link to queries\/test\.parquet, where this write puts rows\./,
    },
    {
      name: 'the file of another split that leads through a link outside to the link of this one',
      files: {
        'dataset/README.md': queriesConfig({
          dev: 'queries/dev.parquet',
          test: 'queries/test.parquet',
        }),
        'disk/blob': queryRows('q1'),
      },
      links: {
        'queries/test.parquet': '../../disk/blob',
        '../disk/back': '../dataset/queries/test.parquet',
        'queries/dev.parquet': '../../disk/back',
      },
      next: topics('test', 'q2'),
      fault:
        /: queries\/dev\.parquet is a symbolic link to queries\/test\.parquet, where this write puts rows\./,
    },
  ],
  ({ name, through = 'dataset', files, links, next, fault }) =>
    test(`write refuses ${name} with a RangeError that names the folder and says what to do, and changes nothing`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('linked-', {
        files,
      });
      const dataset = join(root.path, 'dataset');
      const folder = join(root.path, through);
      await mkdir(join(root.path, 'disk'), { recursive: true });
      for (const [link, target] of Object.entries(links)) {
        await mkdir(dirname(join(dataset, link)), { recursive: true });
        await symlink(target, join(dataset, link));
      }
      const before = await everyFile(root.path);

      // Act
      const refused = write(next, folder);

      // Assert
      await assert.rejects(refused, (error: unknown) => {
        assert.ok(error instanceof RangeError);
        assert.ok(
          error.message.startsWith(`write changed nothing in ${folder}: `),
          error.message,
        );
        assert.match(error.message, fault);
        assert.match(error.message, NEW_FOLDER);
        return true;
      });
      assert.deepEqual(await everyFile(root.path), before);
    }),
);

void test.each(
  [
    {
      name: 'a link that the dataset does not use',
      link: 'latest',
      target: '../closed/q.parquet',
    },
    {
      name: 'a link with the name of a parquet file that the card does not name',
      link: 'gold/latest.parquet',
      target: '../../closed/gone.parquet',
    },
    {
      name: 'a link at queries.parquet, which topics do not use',
      link: 'queries.parquet',
      target: '../closed/q.parquet',
    },
  ],
  ({ name, link, target }) =>
    test(
      `write into a folder with ${name}, into a folder that the process may not read, puts the queries there and leaves the link`,
      {
        skip:
          process.platform === 'win32' || process.getuid?.() === 0
            ? 'chmod does not refuse a read on Windows or for root'
            : false,
      },
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory('closed-', {
          files: { 'dataset/README.md': '# Pets\n', 'closed/q.parquet': 'x' },
        });
        const dataset = join(root.path, 'dataset');
        await mkdir(dirname(join(dataset, link)), { recursive: true });
        await symlink(target, join(dataset, link));
        const expected: Reads = [
          [{ split: 'dev' }, { topics: ['q1'] }],
          [{ split: 'test' }, { topics: ['q2'] }],
        ];
        await chmod(join(root.path, 'closed'), 0o000);
        try {
          // Act
          await write(topics('dev', 'q1'), dataset);
          await write(topics('test', 'q2'), dataset);

          // Assert
          assert.deepEqual(await reads(expected, dataset), expected);
          assert.equal(await readlink(join(dataset, link)), target);
        } finally {
          await chmod(join(root.path, 'closed'), 0o700);
        }
      },
    ),
);

void test.each(
  [
    {
      name: 'a folder',
      closed: 'dataset/closed',
      card: '# Pets\n',
      links: {},
      next: topics('dev', 'q1'),
      rejection: 'the EACCES of the disk',
      fault: { code: 'EACCES' },
    },
    {
      name: 'the target of a link at the path of the queries file',
      closed: 'closed',
      card: '# Pets\n',
      links: { 'queries/dev.parquet': '../../closed/q.parquet' },
      next: topics('dev', 'q1'),
      rejection: 'the EACCES of the disk',
      fault: { code: 'EACCES' },
    },
    {
      name: 'the target of a link at the path of the corpus',
      closed: 'closed',
      card: '# Pets\n',
      links: { 'corpus.parquet': '../closed/q.parquet' },
      next: topics('dev', 'q1'),
      rejection: 'the EACCES of the disk',
      fault: { code: 'EACCES' },
    },
    {
      name: 'the target of a link at the path of the qrels',
      closed: 'closed',
      card: '# Pets\n',
      links: { 'qrels/dev.parquet': '../../closed/q.parquet' },
      next: collection('dev', 'g1'),
      rejection: 'the EACCES of the disk',
      fault: { code: 'EACCES' },
    },
    {
      name: 'the target of a link at the queries file of another split',
      closed: 'closed',
      card: queriesConfig({
        dev: 'queries/dev.parquet',
        test: 'queries/test.parquet',
      }),
      links: { 'queries/test.parquet': '../../closed/q.parquet' },
      next: topics('dev', 'q1'),
      rejection: 'the EACCES of the disk',
      fault: { code: 'EACCES' },
    },
    {
      name: 'the target of a link in a glob of the qrels of another split',
      closed: 'closed',
      card: configs(
        '- config_name: default\n  data_files:\n  - split: test\n    path: qrels/te*.parquet\n',
      ),
      links: { 'qrels/te1.parquet': '../../closed/q.parquet' },
      next: topics('dev', 'q1'),
      rejection: 'the EACCES of the disk',
      fault: { code: 'EACCES' },
    },
    {
      name: 'the target of a link in place of the folder of the queries',
      closed: 'closed',
      card: '# Pets\n',
      links: { queries: '../closed/deep' },
      next: topics('dev', 'q1'),
      rejection: 'a RangeError',
      fault: {
        name: 'RangeError',
        message: /: queries\/dev\.parquet lies below queries, which is a/,
      },
    },
  ],
  ({ name, closed, card, links, next, rejection, fault }) =>
    test(
      `write rejects with ${rejection} for ${name} that the process may not read, and changes nothing`,
      {
        skip:
          process.platform === 'win32' || process.getuid?.() === 0
            ? 'chmod does not refuse a read on Windows or for root'
            : false,
      },
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory('closed-', {
          files: {
            'dataset/README.md': card,
            [`${closed}/q.parquet`]: 'x',
          },
        });
        const dataset = join(root.path, 'dataset');
        for (const [link, target] of Object.entries(links)) {
          await mkdir(dirname(join(dataset, link)), { recursive: true });
          await symlink(target, join(dataset, link));
        }
        const before = await everyFile(root.path);
        await chmod(join(root.path, closed), 0o000);
        try {
          // Act
          const failed = write(next, dataset);

          // Assert
          await assert.rejects(failed, fault);
        } finally {
          await chmod(join(root.path, closed), 0o700);
        }
        assert.deepEqual(await everyFile(root.path), before);
      },
    ),
);

void test(
  'write refuses a folder that holds a folder whose name is not UTF-8 with the FileNotFoundError of a read, and changes nothing',
  {
    skip:
      process.platform === 'linux'
        ? false
        : 'only Linux keeps a name that is not UTF-8',
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('named-', {
      files: { 'README.md': '# Pets\n' },
    });
    await mkdir(
      Buffer.concat([Buffer.from(join(folder.path, 'f')), Buffer.of(0xe9)]),
    );
    const before = await everyFile(folder.path);

    // Act
    const refused = write(topics('dev', 'q1'), folder.path);

    // Assert
    await assert.rejects(refused, (error: unknown) => {
      assert.ok(error instanceof FileNotFoundError);
      assert.equal(error.path, 'f\uFFFD');
      return true;
    });
    assert.deepEqual(await everyFile(folder.path), before);
  },
);

void test('write refuses a card that names the file of another split in another case than the disk has it, on a disk that ignores case, and changes nothing', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('folded-', {
    files: {
      'README.md': queriesConfig({
        dev: 'gold/dev.parquet',
        test: 'gold/test.parquet',
      }),
      'gold/Test.parquet': queryRows('q0'),
    },
  });
  if (!existsSync(join(folder.path, 'gold', 'test.parquet'))) {
    t.skip('The disk of the temporary folder tells Test from test');
    return;
  }
  const before = await everyFile(folder.path);

  // Act
  const refused = write(topics('dev', 'q1'), folder.path);

  // Assert
  await assert.rejects(refused, (error: unknown) => {
    assert.ok(error instanceof RangeError);
    assert.match(
      error.message,
      /: gold\/test\.parquet is there, and the folder lists no file of that name: /,
    );
    assert.match(error.message, NEW_FOLDER);
    return true;
  });
  assert.deepEqual(await everyFile(folder.path), before);
});

void test.each(
  [
    {
      name: 'at the path of the queries file',
      at: 'queries/dev.parquet',
      fault:
        'queries/dev.parquet is there, and the folder lists no file of that name: ',
    },
    {
      name: 'in place of the folder of the queries',
      at: 'queries',
      fault: 'queries/dev.parquet lies below queries, which is ',
    },
  ],
  ({ name, at, fault }) =>
    test(
      `write refuses a named pipe ${name} with a RangeError that names the folder and says what to do, changes nothing, and waits for no writer of the pipe`,
      {
        skip: process.platform === 'win32' ? 'Windows has no mkfifo' : false,
      },
      async (t) => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('pipe-', {
          files: { 'README.md': '# Pets\n' },
        });
        const pipe = join(folder.path, at);
        await mkdir(dirname(pipe), { recursive: true });
        await new Command('mkfifo', [pipe], {
          env: process.env,
          clock: globalThis,
        }).run();
        const before = await everyFile(folder.path);

        // Act
        const refused = write(topics('dev', 'q1'), folder.path);

        // Assert
        try {
          await Promise.race([
            assert.rejects(refused, (error: unknown) => {
              assert.ok(error instanceof RangeError);
              assert.ok(
                error.message.startsWith(
                  `write changed nothing in ${folder.path}: ${fault}`,
                ),
                error.message,
              );
              assert.match(error.message, NEW_FOLDER);
              return true;
            }),
            once(t.signal, 'abort'),
          ]);
          assert.deepEqual(await everyFile(folder.path), before);
        } finally {
          // To open both ends waits for no program, and lets a write that waits go on.
          await using _writer = await open(
            pipe,
            constants.O_RDWR | constants.O_NONBLOCK,
          );
          await Promise.allSettled([refused]);
        }
      },
    ),
);

void test.each(
  [
    {
      name: 'a card that is no YAML',
      files: { 'README.md': '---\nconfigs: [\n---\n' },
      fault: /README\.md/,
    },
    {
      name: 'a corpus config with several splits and not the one that is written',
      files: {
        'README.md': configs(
          splitPaths('corpus', {
            dev: 'c/dev.parquet',
            train: 'c/train.parquet',
          }),
        ),
      },
      fault:
        /^README\.md: the config "corpus" has no split "test", and more than one split: dev, train$/,
    },
    {
      name: 'qrels of another form',
      files: {
        'README.md': configs(sharedPath('default', 'qrels.tsv')),
        'qrels.tsv': 'g1\t6106\t1\n',
      },
      fault:
        /^qrels\.tsv: the file is neither JSON Lines \(\.jsonl\) nor parquet \(\.parquet\), and the split "train" of the config "default" names it$/,
    },
    {
      name: 'a queries file with a row that has no text',
      files: {
        'README.md': configs(
          sharedPath('corpus', 'corpus.parquet') +
            sharedPath('queries', 'queries.parquet') +
            splitPaths('default', { test: 'qrels/test.parquet' }),
        ),
        'corpus.parquet': CORPUS,
        'queries.parquet': parquet({ _id: ['g1'], title: ['x'] }),
        'qrels/test.parquet': gradeRows('g1'),
      },
      fault: /^queries\.parquet: row 1: text is a string, not undefined$/,
    },
  ],
  ({ name, files, fault }) =>
    test(`write refuses ${name} with a RefusedDataError, as read does, and changes nothing`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('unread-', {
        files,
      });
      const before = await everyFile(folder.path);

      // Act
      const refused = write(collection('test', 'g1'), folder.path);

      // Assert
      await assert.rejects(refused, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.match(error.message, fault);
        return true;
      });
      await assert.rejects(
        layout({ split: 'test' }).read(new DirFileSystem(folder.path)),
        RefusedDataError,
      );
      assert.deepEqual(await everyFile(folder.path), before);
    }),
);

void test.each(
  [
    { name: 'the empty subset', target: { subset: '', split: 'dev' } },
    { name: 'the subset "."', target: { subset: '.', split: 'dev' } },
    { name: 'the subset ".."', target: { subset: '..', split: 'dev' } },
    {
      name: 'a subset with a wildcard',
      target: { subset: 'a[b]', split: 'dev' },
    },
    {
      name: 'a subset with the name of a file of queries',
      target: { subset: 'dev.parquet', split: 'dev' },
    },
    {
      name: 'a subset with a sign that datasets refuses in the name of a config',
      target: { subset: 'a:b', split: 'dev' },
      fault: /The config "a:b-corpus" of README\.md has one of/,
    },
    {
      name: 'the split queries',
      target: { split: 'queries' },
      fault:
        /: write takes no split "queries": .* Instead, give the split another name$/,
    },
  ],
  ({
    name,
    target,
    fault = /: the subset ".*" gives no folder of its own below queries\/ and qrels\/: /,
  }) =>
    test(`write refuses ${name} with a RangeError, and changes nothing`, async () => {
      // Arrange
      await using folder = await arrange(undefined, {
        earlier: false,
        writes: [collection('dev', 'g1')],
      });
      const before = await everyFile(folder.path);
      const ungraded = new Topics({
        corpus: new MemoryCorpus(
          new Map([['6106', { title: 'Pool', text: 'x' }]]),
        ),
        queries: new Map([['q2', 'text q2']]),
        ignoreIdenticalIds: false,
      });

      // Act
      const refused = new HfDatasetLayout(target).write(ungraded, folder.path);

      // Assert
      await assert.rejects(refused, (error: unknown) => {
        assert.ok(error instanceof RangeError);
        assert.ok(
          error.message.startsWith(`write changed nothing in ${folder.path}: `),
          error.message,
        );
        assert.match(error.message, fault);
        assert.match(
          error.message,
          /Instead, give the (?:split|subset) another name$/,
        );
        return true;
      });
      assert.deepEqual(await everyFile(folder.path), before);
    }),
);
