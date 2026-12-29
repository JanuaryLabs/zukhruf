import assert from 'node:assert/strict';

import { type Tree, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import moveTestCollectionToCapricious, {
  COLLECTIONS_RELEASE,
} from './move-test-collection-to-capricious.ts';

const prefix = 'move-test-collection-to-capricious:';

/** A pin below every release of capricious, so also below COLLECTIONS_RELEASE. */
const old = '0.0.0-stage';
const newer = '99.0.0';

/** What a manifest declares, and nothing else. */
interface Pins {
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

function manifestText(name: string, pins: Pins): string {
  return `${JSON.stringify({ name, ...pins }, null, 2)}\n`;
}

/** The text of each path, as the tree has it now. */
function texts(
  tree: Tree,
  paths: Iterable<string>,
): Record<string, string | null> {
  return Object.fromEntries(
    Array.from(paths, (path) => [path, tree.read(path, 'utf8')]),
  );
}

void test.each(
  [
    {
      title:
        'an import of a renamed name, a moved name and a name that stays is written once, each use beside it gets the new name, and so do a second import and a re-export',
      before: `import { HfDatasetLayout, Topics, Qrels } from '@zukhruf/evals/ranking'; export const first = [HfDatasetLayout, Topics, Qrels];
import { type HfDatasetSplitOptions } from '@zukhruf/evals/ranking'; export const second = (options: HfDatasetSplitOptions) => new HfDatasetLayout(options);
export { HfDatasetLayout as Layout, TrecRun } from '@zukhruf/evals/ranking'; export const third = HfDatasetLayout;
`,
      after: `import { Qrels } from '@zukhruf/evals/ranking';
import { MtebLayout, Topics } from '@capricious/collections'; export const first = [MtebLayout, Topics, Qrels];
import { type MtebSplitOptions } from '@capricious/collections'; export const second = (options: MtebSplitOptions) => new MtebLayout(options);
export { TrecRun } from '@zukhruf/evals/ranking';
export { MtebLayout as Layout } from '@capricious/collections'; export const third = MtebLayout;
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout) and Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebSplitOptions (the new name of HfDatasetSplitOptions) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `3 re-exports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'a parameter that shadows the import of a renamed class stays with its uses, and the uses outside it get the new name',
      before: `import { HfDatasetLayout } from '@zukhruf/evals/ranking';

export const splits = [{ split: 'test' }].map((HfDatasetLayout) => HfDatasetLayout.split);
export const layouts = splits.map((split) => new HfDatasetLayout({ split }));
`,
      after: `import { MtebLayout } from '@capricious/collections';

export const splits = [{ split: 'test' }].map((HfDatasetLayout) => HfDatasetLayout.split);
export const layouts = splits.map((split) => new MtebLayout({ split }));
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'an import of moved and kept names is split, and each comment on a kept name stays',
      before: `import {
  type Corpus,
  NormalizedDcg,
  // the grades
  Qrels,
  TestCollection,
  TrecRun, // the runs
  Topics,
} from '@zukhruf/evals/ranking';
import { open } from 'node:fs/promises';

export const parts = [NormalizedDcg, Qrels, TestCollection, TrecRun, Topics, open];
export type Documents = Corpus;
`,
      after: `import {
  NormalizedDcg,
  // the grades
  Qrels,
  TrecRun, // the runs
} from '@zukhruf/evals/ranking';
import { type Corpus, TestCollection, Topics } from '@capricious/collections';
import { open } from 'node:fs/promises';

export const parts = [NormalizedDcg, Qrels, TestCollection, TrecRun, Topics, open];
export type Documents = Corpus;
`,
      moves: [
        `1 imports Corpus, TestCollection and Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'where the file imports the new name from another module, the import keeps the old name',
      before: `import { MtebLayout } from './mteb.ts';
import { HfDatasetLayout } from '@zukhruf/evals/ranking';
export const a = [MtebLayout, HfDatasetLayout];
`,
      after: `import { MtebLayout } from './mteb.ts';
import { MtebLayout as HfDatasetLayout } from '@capricious/collections';
export const a = [MtebLayout, HfDatasetLayout];
`,
      moves: [
        `2 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
  ],
  ({ title, before, after, moves }) =>
    test(`${title}, and a second run changes nothing`, async () => {
      const path = 'apps/search/src/layout.ts';
      const tree = generatorTree();
      writeJson(tree, 'package.json', {
        name: '@acme/source',
        dependencies: { '@capricious/collections': newer },
      });
      tree.write(path, before);

      const { nextSteps } = await moveTestCollectionToCapricious(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(
        nextSteps,
        moves.map((line) => `${prefix} ${path}:${line}`),
      );

      const { nextSteps: again } = await moveTestCollectionToCapricious(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(again, []);
    }),
);

const every = `where it reads one of them, import BeirLayout, BeirSplitOptions, Corpus, DepthPool, Document, MtebLayout (the new name of HfDatasetLayout), MtebSplitOptions (the new name of HfDatasetSplitOptions), JsonQrelsLayout, Layout, MemoryCorpus, Pair, Pool, QueryFormat, SplitData, TestCollection, TextQuery, Topics, TopicsData, TopicsWithQrels and WhenText from '@capricious/collections' by hand.`;

void test.each(
  [
    {
      title: 'an import inside a template string',
      code: `export const root = (split: string) => ({
  'data/corpus.jsonl': '',
  'src/collections/tiny.ts': \`import { open } from 'node:fs/promises';
import {
  type HfDatasetSplitOptions,
  HfDatasetLayout,
  TrecRun,
} from '@zukhruf/evals/ranking';

export default new HfDatasetLayout({ split: '\${split}' });
\`,
});
`,
      warnings: [
        `4 imports HfDatasetLayout and HfDatasetSplitOptions from '@zukhruf/evals/ranking' in a string, so it stays; import MtebLayout (the new name of HfDatasetLayout) and MtebSplitOptions (the new name of HfDatasetSplitOptions) from '@capricious/collections' by hand.`,
      ],
    },
    {
      title: 'a namespace import',
      code: `import * as ranking from '@zukhruf/evals/ranking';

export const pool = new ranking.DepthPool({ depth: 10 });
`,
      warnings: [
        `1 imports '@zukhruf/evals/ranking' as a namespace, so it stays; ${every}`,
      ],
    },
  ],
  ({ title, code, warnings }) =>
    test(`${title} stays, and a next step names the line and the step to take by hand`, async () => {
      const path = 'apps/search/src/root.test.ts';
      const tree = generatorTree();
      tree.write(path, code);

      const { nextSteps } = await moveTestCollectionToCapricious(tree);

      assert.equal(tree.read(path, 'utf8'), code);
      assert.deepEqual(
        nextSteps,
        warnings.map((line) => `${prefix} ${path}:${line}`),
      );
    }),
);

test('each new RelevanceEvaluator of a file that imports TestCollection stays, under its name or an alias, and is a next step after the moves', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    dependencies: { '@capricious/collections': newer },
  });
  tree.write(
    'apps/search/src/aliased.ts',
    `import type { TestCollection } from '@capricious/collections';
import { RelevanceEvaluator as Evaluator } from '@zukhruf/evals/ranking';

export const score = (collection: TestCollection) => new Evaluator(collection, []);
`,
  );
  tree.write(
    'apps/search/src/score.ts',
    `import { RelevanceEvaluator, type TestCollection } from '@zukhruf/evals/ranking';

export const score = (collection: TestCollection) =>
  new RelevanceEvaluator(collection, []);
`,
  );
  const byHand = `makes a RelevanceEvaluator, which no longer takes a TestCollection, so it stays; where it gets one, make a RetrievalEvaluator from '@capricious/collections' by hand.`;

  const { nextSteps } = await moveTestCollectionToCapricious(tree);

  assert.deepEqual(
    texts(tree, ['apps/search/src/aliased.ts', 'apps/search/src/score.ts']),
    {
      'apps/search/src/aliased.ts': `import type { TestCollection } from '@capricious/collections';
import { RelevanceEvaluator as Evaluator } from '@zukhruf/evals/ranking';

export const score = (collection: TestCollection) => new Evaluator(collection, []);
`,
      'apps/search/src/score.ts': `import { RelevanceEvaluator } from '@zukhruf/evals/ranking';
import type { TestCollection } from '@capricious/collections';

export const score = (collection: TestCollection) =>
  new RelevanceEvaluator(collection, []);
`,
    },
  );
  assert.deepEqual(nextSteps, [
    `${prefix} apps/search/src/score.ts:1 imports TestCollection from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
    `${prefix} apps/search/src/aliased.ts:4 ${byHand}`,
    `${prefix} apps/search/src/score.ts:4 ${byHand}`,
  ]);
});

void test.each(
  [
    {
      title: 'exact pins below the release rise to it as exact versions',
      before: {
        dependencies: {
          '@acme/search': '1.0.0',
          '@capricious/assessor': old,
          '@capricious/cli': old,
          zod: '^4.6.7',
        },
      },
      after: {
        dependencies: {
          '@acme/search': '1.0.0',
          '@capricious/assessor': COLLECTIONS_RELEASE,
          '@capricious/cli': COLLECTIONS_RELEASE,
          '@capricious/collections': COLLECTIONS_RELEASE,
          zod: '^4.6.7',
        },
      },
      steps: [
        `@capricious/assessor ${old} -> ${COLLECTIONS_RELEASE}; run npm install`,
        `@capricious/cli ${old} -> ${COLLECTIONS_RELEASE}; run npm install`,
        `gets @capricious/collections ${COLLECTIONS_RELEASE} in dependencies, the range of its @capricious/assessor; run npm install`,
      ],
    },
    {
      title:
        'a peer range that admits the release stays, and the new package goes beside it',
      before: { peerDependencies: { '@capricious/run': `>=${old}` } },
      after: {
        peerDependencies: {
          '@capricious/collections': `>=${old}`,
          '@capricious/run': `>=${old}`,
        },
      },
      steps: [
        `gets @capricious/collections >=${old} in peerDependencies, the range of its @capricious/run; run npm install`,
      ],
    },
  ],
  ({ title, before, after, steps }) =>
    test(`${title}, and a second run changes nothing`, async () => {
      const tree = generatorTree();
      const manifest = 'apps/search/package.json';
      const path = 'apps/search/src/topics.ts';
      tree.write(manifest, manifestText('@acme/search-eval', before));
      tree.write(
        path,
        `export type { Topics } from '@zukhruf/evals/ranking';\n`,
      );

      const { nextSteps } = await moveTestCollectionToCapricious(tree);

      const written = {
        [manifest]: manifestText('@acme/search-eval', after),
        [path]: `export type { Topics } from '@capricious/collections';\n`,
      };
      assert.deepEqual(texts(tree, [manifest, path]), written);
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:1 re-exports Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        ...steps.map((step) => `${prefix} ${manifest} ${step}`),
      ]);

      const { nextSteps: again } = await moveTestCollectionToCapricious(tree);

      assert.deepEqual(texts(tree, [manifest, path]), written);
      assert.deepEqual(again, []);
    }),
);

const undeclared = `does not declare @capricious/collections, which its code imports, and has no range of a package of capricious that fits it; add it at ${COLLECTIONS_RELEASE} or a newer release by hand.`;

test('latest in dependencies stays with a next step, and a second run changes nothing', async () => {
  const pins = { dependencies: { '@capricious/assessor': 'latest' } };
  const tree = generatorTree();
  const manifest = 'apps/search/package.json';
  const path = 'apps/search/src/topics.ts';
  const root = manifestText('@acme/source', {
    dependencies: { '@capricious/cli': newer },
  });
  tree.write('package.json', root);
  tree.write(manifest, manifestText('@acme/search-eval', pins));
  tree.write(path, `export type { Topics } from '@zukhruf/evals/ranking';\n`);

  const { nextSteps } = await moveTestCollectionToCapricious(tree);

  const written = {
    'package.json': root,
    [manifest]: manifestText('@acme/search-eval', pins),
    [path]: `export type { Topics } from '@capricious/collections';\n`,
  };
  assert.deepEqual(texts(tree, Object.keys(written)), written);
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:1 re-exports Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
    `${prefix} ${manifest} dependencies @capricious/assessor latest does not require ${COLLECTIONS_RELEASE} or a newer release, so it stays; move it there by hand.`,
    `${prefix} ${manifest} ${undeclared}`,
  ]);

  await moveTestCollectionToCapricious(tree);

  assert.deepEqual(texts(tree, Object.keys(written)), written);
});

test('a file with no package.json above it that declares a package of capricious moves, its package.json stays, and a next step asks for the dependency', async () => {
  const tree = generatorTree();
  const manifest = 'recipes/beir-keyword/package.json';
  const path = 'recipes/beir-keyword/beir.ts';
  const pins = manifestText('@acme/beir-keyword', {
    dependencies: { '@zukhruf/evals': '^0.8.595' },
  });
  tree.write(manifest, pins);
  tree.write(
    path,
    `import { BeirLayout, type SplitData } from '@zukhruf/evals/ranking';\n`,
  );

  const { nextSteps } = await moveTestCollectionToCapricious(tree);

  assert.deepEqual(texts(tree, [manifest, path]), {
    [manifest]: pins,
    [path]: `import { BeirLayout, type SplitData } from '@capricious/collections';\n`,
  });
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:1 imports BeirLayout and SplitData from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
    `${prefix} ${path} imports @capricious/collections, and no package.json up from it declares @capricious/assessor, @capricious/cli, @capricious/datasets, @capricious/declarations, @capricious/report, @capricious/run, @capricious/stages or @capricious/collections; add @capricious/collections to its package.json at the version of @capricious/assessor it installs by hand.`,
  ]);
});
