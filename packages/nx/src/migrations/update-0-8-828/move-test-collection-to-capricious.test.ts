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
        'a re-export of renamed names keeps the names that the file exported, beside an import of one of them that gets the new name',
      before: `export { HfDatasetLayout, type HfDatasetSplitOptions } from '@zukhruf/evals/ranking';
import { HfDatasetLayout } from '@zukhruf/evals/ranking';

export const layout = new HfDatasetLayout({ split: 'test' });
`,
      after: `export { MtebLayout as HfDatasetLayout, type MtebSplitOptions as HfDatasetSplitOptions } from '@capricious/collections';
import { MtebLayout } from '@capricious/collections';

export const layout = new MtebLayout({ split: 'test' });
`,
      moves: [
        `1 re-exports MtebLayout (the new name of HfDatasetLayout) and MtebSplitOptions (the new name of HfDatasetSplitOptions) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title: 'an import of moved names alone names @capricious/collections',
      before: `import { MemoryCorpus, Topics } from '@zukhruf/evals/ranking';

export const topics = new Topics({ corpus: new MemoryCorpus(new Map()), queries: new Map(), ignoreIdenticalIds: false });
`,
      after: `import { MemoryCorpus, Topics } from '@capricious/collections';

export const topics = new Topics({ corpus: new MemoryCorpus(new Map()), queries: new Map(), ignoreIdenticalIds: false });
`,
      moves: [
        `1 imports MemoryCorpus and Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'each of the 20 names moves, and Qrels, the runs, the formats and the measures stay',
      before: `import type { BeirLayout, BeirSplitOptions, Corpus, DepthPool, Document, HfDatasetLayout, HfDatasetSplitOptions, JsonQrelsLayout, Layout, MemoryCorpus, Pair, Pool, QueryFormat, SplitData, TestCollection, TextQuery, Topics, TopicsData, TopicsWithQrels, WhenText, Qrels, Run, TrecRun, JsonLinesQrels, QrelsKeys, Measure, RunEvaluation, RelevanceEvaluator } from '@zukhruf/evals/ranking';
`,
      after: `import type { Qrels, Run, TrecRun, JsonLinesQrels, QrelsKeys, Measure, RunEvaluation, RelevanceEvaluator } from '@zukhruf/evals/ranking';
import type { BeirLayout, BeirSplitOptions, Corpus, DepthPool, Document, MtebLayout, MtebSplitOptions, JsonQrelsLayout, Layout, MemoryCorpus, Pair, Pool, QueryFormat, SplitData, TestCollection, TextQuery, Topics, TopicsData, TopicsWithQrels, WhenText } from '@capricious/collections';
`,
      moves: [
        `1 imports BeirLayout, BeirSplitOptions, Corpus, DepthPool, Document, MtebLayout (the new name of HfDatasetLayout), MtebSplitOptions (the new name of HfDatasetSplitOptions), JsonQrelsLayout, Layout, MemoryCorpus, Pair, Pool, QueryFormat, SplitData, TestCollection, TextQuery, Topics, TopicsData, TopicsWithQrels and WhenText from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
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
        'an import that keeps only types becomes an import type, and one that moves only types gives an import type, in the quotes of the file',
      before: `import { HfDatasetLayout, type Qrels } from "@zukhruf/evals/ranking";
import { TrecRun, type Topics } from "@zukhruf/evals/ranking";

export const read = (topics: Topics): Qrels => new HfDatasetLayout({ split: TrecRun.name }).read(topics);
`,
      after: `import type { Qrels } from "@zukhruf/evals/ranking";
import { MtebLayout } from "@capricious/collections";
import { TrecRun } from "@zukhruf/evals/ranking";
import type { Topics } from "@capricious/collections";

export const read = (topics: Topics): Qrels => new MtebLayout({ split: TrecRun.name }).read(topics);
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'a type-only import of moved and kept names gives two type-only imports',
      before: `import type { Qrels, SplitData, Topics } from '@zukhruf/evals/ranking';

export type Parts = [Qrels, SplitData, Topics];
`,
      after: `import type { Qrels } from '@zukhruf/evals/ranking';
import type { SplitData, Topics } from '@capricious/collections';

export type Parts = [Qrels, SplitData, Topics];
`,
      moves: [
        `1 imports SplitData and Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'HfDatasetLayout and HfDatasetSplitOptions get their new names with each use; a local that shadows the import, a property and a string stay, and a shorthand property and a local export keep the name they had',
      before: `import { HfDatasetLayout, type HfDatasetSplitOptions } from '@zukhruf/evals/ranking';

/** Reads a split with {@link HfDatasetLayout}. */
export function layout(options: HfDatasetSplitOptions): HfDatasetLayout {
  return new HfDatasetLayout(options);
}
export function wrap(HfDatasetLayout: string) {
  return HfDatasetLayout.length;
}
export const registry = { HfDatasetLayout };
export const read = (layouts: { HfDatasetLayout: number }) => layouts.HfDatasetLayout;
export const label = 'HfDatasetLayout';
export { HfDatasetLayout };
`,
      after: `import { MtebLayout, type MtebSplitOptions } from '@capricious/collections';

/** Reads a split with {@link MtebLayout}. */
export function layout(options: MtebSplitOptions): MtebLayout {
  return new MtebLayout(options);
}
export function wrap(HfDatasetLayout: string) {
  return HfDatasetLayout.length;
}
export const registry = { HfDatasetLayout: MtebLayout };
export const read = (layouts: { HfDatasetLayout: number }) => layouts.HfDatasetLayout;
export const label = 'HfDatasetLayout';
export { MtebLayout as HfDatasetLayout };
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout) and MtebSplitOptions (the new name of HfDatasetSplitOptions) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'an alias stays, with its uses, and the name before it is the new one',
      before: `import { HfDatasetLayout as Layout, Qrels as Grades, type HfDatasetSplitOptions as Options, Topics as Queries } from '@zukhruf/evals/ranking';

export const layout = (options: Options) => [new Layout(options), Grades, Queries];
`,
      after: `import { Qrels as Grades } from '@zukhruf/evals/ranking';
import { MtebLayout as Layout, type MtebSplitOptions as Options, Topics as Queries } from '@capricious/collections';

export const layout = (options: Options) => [new Layout(options), Grades, Queries];
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout), MtebSplitOptions (the new name of HfDatasetSplitOptions) and Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'a re-export moves and is split as an import is, and keeps the name that the file exported',
      before: `export { HfDatasetLayout, Pool as Pairs, Qrels } from '@zukhruf/evals/ranking';
export type { Corpus, HfDatasetSplitOptions as Options } from '@zukhruf/evals/ranking';
`,
      after: `export { Qrels } from '@zukhruf/evals/ranking';
export { MtebLayout as HfDatasetLayout, Pool as Pairs } from '@capricious/collections';
export type { Corpus, MtebSplitOptions as Options } from '@capricious/collections';
`,
      moves: [
        `1 re-exports MtebLayout (the new name of HfDatasetLayout) and Pool from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 re-exports Corpus and MtebSplitOptions (the new name of HfDatasetSplitOptions) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'the names join the import of @capricious/collections that the file has already, where a renamed class whose new name it has keeps the old one',
      before: `import { MtebLayout, RetrievalEvaluator } from '@capricious/collections';
import { HfDatasetLayout, type Pair, Topics } from '@zukhruf/evals/ranking';
import { open } from 'node:fs/promises';

export const parts = [new HfDatasetLayout({ split: 'test' }), MtebLayout, RetrievalEvaluator, Topics, open];
export type Pairs = Pair[];
`,
      after: `import { MtebLayout, RetrievalEvaluator, MtebLayout as HfDatasetLayout, type Pair, Topics } from '@capricious/collections';
import { open } from 'node:fs/promises';

export const parts = [new HfDatasetLayout({ split: 'test' }), MtebLayout, RetrievalEvaluator, Topics, open];
export type Pairs = Pair[];
`,
      moves: [
        `2 imports MtebLayout (the new name of HfDatasetLayout), Pair and Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'types join an import type of @capricious/collections with no marker of their own, and a value does not',
      before: `import type { Corpus } from '@capricious/collections';
import { type Pair, type Qrels } from '@zukhruf/evals/ranking';
import { Pool } from '@zukhruf/evals/ranking';

export type Parts = [Corpus, Pair, Qrels, Pool];
`,
      after: `import type { Corpus, Pair } from '@capricious/collections';
import type { Qrels } from '@zukhruf/evals/ranking';
import { Pool } from '@capricious/collections';

export type Parts = [Corpus, Pair, Qrels, Pool];
`,
      moves: [
        `2 imports Pair from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `3 imports Pool from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'types join an import of values of @capricious/collections, each marked as a type, when the file has no import type of it',
      before: `import { MemoryCorpus } from '@capricious/collections';
import type { Topics } from '@zukhruf/evals/ranking';

export const corpus = (topics: Topics) => [topics, MemoryCorpus];
`,
      after: `import { MemoryCorpus, type Topics } from '@capricious/collections';

export const corpus = (topics: Topics) => [topics, MemoryCorpus];
`,
      moves: [
        `2 imports Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title: 'the names of two imports of the module become one import',
      before: `import { Qrels, Topics } from '@zukhruf/evals/ranking';
import {
  HfDatasetLayout,
} from '@zukhruf/evals/ranking';

export const parts = [Qrels, Topics, HfDatasetLayout];
`,
      after: `import { Qrels } from '@zukhruf/evals/ranking';
import {
  MtebLayout, Topics,
} from '@capricious/collections';

export const parts = [Qrels, Topics, MtebLayout];
`,
      moves: [
        `1 imports Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'where a parameter has the new name, the import keeps the old name, and no use changes',
      before: `import { HfDatasetLayout } from '@zukhruf/evals/ranking';
export function f(MtebLayout: new (o: object) => { read(): void }) {
  return [new HfDatasetLayout({ split: 'test' }), new MtebLayout({ split: 'x' })];
}
`,
      after: `import { MtebLayout as HfDatasetLayout } from '@capricious/collections';
export function f(MtebLayout: new (o: object) => { read(): void }) {
  return [new HfDatasetLayout({ split: 'test' }), new MtebLayout({ split: 'x' })];
}
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `1 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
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
    {
      title:
        'where the file declares the new name of a type, the import keeps the old name',
      before: `import type { HfDatasetSplitOptions } from '@zukhruf/evals/ranking';

export interface MtebSplitOptions extends HfDatasetSplitOptions {}
export type CapriciousMtebSplitOptions = MtebSplitOptions;
`,
      after: `import type { MtebSplitOptions as HfDatasetSplitOptions } from '@capricious/collections';

export interface MtebSplitOptions extends HfDatasetSplitOptions {}
export type CapriciousMtebSplitOptions = MtebSplitOptions;
`,
      moves: [
        `1 imports MtebSplitOptions (the new name of HfDatasetSplitOptions) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `1 imports MtebSplitOptions of '@capricious/collections' as HfDatasetSplitOptions, since the file names MtebSplitOptions already`,
      ],
    },
    {
      title:
        'where a parameter shadows the import of the new name that the file has, the import of the old class keeps the old name beside it',
      before: `import { MtebLayout } from '@capricious/collections';
import { HfDatasetLayout } from '@zukhruf/evals/ranking';

export const first = MtebLayout;
export const pair = (MtebLayout: unknown) => [MtebLayout, HfDatasetLayout];
`,
      after: `import { MtebLayout, MtebLayout as HfDatasetLayout } from '@capricious/collections';

export const first = MtebLayout;
export const pair = (MtebLayout: unknown) => [MtebLayout, HfDatasetLayout];
`,
      moves: [
        `2 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'where the file imports the new name under an alias already, the import of the old class keeps the old name beside it',
      before: `import { MtebLayout as Mteb } from '@capricious/collections';
import { HfDatasetLayout } from '@zukhruf/evals/ranking';

export const layouts = [Mteb, HfDatasetLayout];
`,
      after: `import { MtebLayout as Mteb, MtebLayout as HfDatasetLayout } from '@capricious/collections';

export const layouts = [Mteb, HfDatasetLayout];
`,
      moves: [
        `2 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'where the file re-exports the new name of another module, the import keeps the old name',
      before: `import { HfDatasetLayout } from '@zukhruf/evals/ranking';
export { MtebLayout } from './mteb.ts';

export const layout = new HfDatasetLayout({ split: 'test' });
`,
      after: `import { MtebLayout as HfDatasetLayout } from '@capricious/collections';
export { MtebLayout } from './mteb.ts';

export const layout = new HfDatasetLayout({ split: 'test' });
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `1 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'a value whose new name the file imports as a type keeps the old name in an import of its own',
      before: `import type { MtebLayout } from '@capricious/collections';
import { HfDatasetLayout } from '@zukhruf/evals/ranking';
export const a = (x: MtebLayout) => new HfDatasetLayout(x);
`,
      after: `import type { MtebLayout } from '@capricious/collections';
import { MtebLayout as HfDatasetLayout } from '@capricious/collections';
export const a = (x: MtebLayout) => new HfDatasetLayout(x);
`,
      moves: [
        `2 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'a moved type joins an import type that has the new name of a moved value, and the moved values get an import of their own',
      before: `import type { Corpus, MtebLayout } from '@capricious/collections';
import { HfDatasetLayout, Topics } from '@zukhruf/evals/ranking';
import type { Pair } from '@zukhruf/evals/ranking';

export const a = (x: MtebLayout, y: Corpus, z: Pair) => [new HfDatasetLayout(x), Topics, y, z];
`,
      after: `import type { Corpus, MtebLayout, Pair } from '@capricious/collections';
import { MtebLayout as HfDatasetLayout, Topics } from '@capricious/collections';

export const a = (x: MtebLayout, y: Corpus, z: Pair) => [new HfDatasetLayout(x), Topics, y, z];
`,
      moves: [
        `2 imports MtebLayout (the new name of HfDatasetLayout) and Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `3 imports Pair from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'a value joins an import of values that has its new name as a type, and keeps the old name there',
      before: `import { type MtebLayout, RetrievalEvaluator } from '@capricious/collections';
import { HfDatasetLayout } from '@zukhruf/evals/ranking';

export const a = (x: MtebLayout) => [new HfDatasetLayout(x), RetrievalEvaluator];
`,
      after: `import { type MtebLayout, RetrievalEvaluator, MtebLayout as HfDatasetLayout } from '@capricious/collections';

export const a = (x: MtebLayout) => [new HfDatasetLayout(x), RetrievalEvaluator];
`,
      moves: [
        `2 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'where the file imports the new name of another module under an alias, and re-exports the new name as a type, the import keeps the old name',
      before: `export type { MtebLayout } from '@capricious/collections';
import { MtebLayout as Other } from './mteb.ts';
import { HfDatasetLayout } from '@zukhruf/evals/ranking';

export const layouts = [Other, HfDatasetLayout];
`,
      after: `export type { MtebLayout } from '@capricious/collections';
import { MtebLayout as Other } from './mteb.ts';
import { MtebLayout as HfDatasetLayout } from '@capricious/collections';

export const layouts = [Other, HfDatasetLayout];
`,
      moves: [
        `3 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `3 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'another name imported under the alias HfDatasetLayout keeps it, with its uses',
      before: `import { Qrels as HfDatasetLayout, Topics } from '@zukhruf/evals/ranking';
export const a = [HfDatasetLayout, Topics];
`,
      after: `import { Qrels as HfDatasetLayout } from '@zukhruf/evals/ranking';
import { Topics } from '@capricious/collections';
export const a = [HfDatasetLayout, Topics];
`,
      moves: [
        `1 imports Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
      ],
    },
    {
      title:
        'a comment on a kept name stays, and each comment on a name that leaves is a next step',
      before: `import {
  // the collection
  TestCollection, // moved comment
  /* k */ Qrels, // kept comment
  // next of pool
  Pool, // the pool
} from '@zukhruf/evals/ranking'; // trailing
import { Topics, /* the runs */ TrecRun } from '@zukhruf/evals/ranking';
export const a = [TestCollection, Qrels, Pool, Topics, TrecRun];
`,
      after: `import {
  /* k */ Qrels, // kept comment
} from '@zukhruf/evals/ranking';
import { TestCollection, Pool, Topics } from '@capricious/collections'; // trailing
import { /* the runs */ TrecRun } from '@zukhruf/evals/ranking';
export const a = [TestCollection, Qrels, Pool, Topics, TrecRun];
`,
      moves: [
        `1 imports TestCollection and Pool from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `8 imports Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 has the comment // the collection on a name that moves, and the new import does not take it; put it there by hand.`,
        `3 has the comment // moved comment on a name that moves, and the new import does not take it; put it there by hand.`,
        `5 has the comment // next of pool on a name that moves, and the new import does not take it; put it there by hand.`,
        `6 has the comment // the pool on a name that moves, and the new import does not take it; put it there by hand.`,
      ],
    },
    {
      title:
        'a comment after the last name of an import on one line goes with that name when it leaves, and the comment of the name before it stays',
      before: `import { Qrels /* q */, Pool /* p */ } from '@zukhruf/evals/ranking';
export const a = [Qrels, Pool];
`,
      after: `import { Qrels /* q */ } from '@zukhruf/evals/ranking';
import { Pool } from '@capricious/collections';
export const a = [Qrels, Pool];
`,
      moves: [
        `1 imports Pool from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `1 has the comment /* p */ on a name that moves, and the new import does not take it; put it there by hand.`,
      ],
    },
    {
      title:
        'a comment on a line of its own after the last name goes with that name when it leaves',
      before: `import {
  Qrels, // kept comment
  Pool,
  // after the pool
} from '@zukhruf/evals/ranking';
export const a = [Qrels, Pool];
`,
      after: `import {
  Qrels, // kept comment
} from '@zukhruf/evals/ranking';
import { Pool } from '@capricious/collections';
export const a = [Qrels, Pool];
`,
      moves: [
        `1 imports Pool from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `4 has the comment // after the pool on a name that moves, and the new import does not take it; put it there by hand.`,
      ],
    },
    {
      title:
        'where a @typedef of a JavaScript file declares the new name, the import keeps the old name',
      path: 'apps/search/src/layout.js',
      before: `import { HfDatasetLayout } from '@zukhruf/evals/ranking';
/** @typedef {{ a: 1 }} MtebLayout */
/** @param {MtebLayout} p */
export const x = (p) => [p.a, new HfDatasetLayout({ split: 't' })];
`,
      after: `import { MtebLayout as HfDatasetLayout } from '@capricious/collections';
/** @typedef {{ a: 1 }} MtebLayout */
/** @param {MtebLayout} p */
export const x = (p) => [p.a, new HfDatasetLayout({ split: 't' })];
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `1 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'where a @callback of a JavaScript file declares the new name, the import keeps the old name',
      path: 'apps/search/src/layout.js',
      before: `import { HfDatasetLayout } from '@zukhruf/evals/ranking';
/**
 * @callback MtebLayout
 * @param {number} a
 * @returns {number}
 */
/** @type {MtebLayout} */
export const x = (a) => a;
export const y = new HfDatasetLayout({ split: 't' });
`,
      after: `import { MtebLayout as HfDatasetLayout } from '@capricious/collections';
/**
 * @callback MtebLayout
 * @param {number} a
 * @returns {number}
 */
/** @type {MtebLayout} */
export const x = (a) => a;
export const y = new HfDatasetLayout({ split: 't' });
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `1 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'where a JSDoc @import of a JavaScript file gives the new name of another module, the import keeps the old name',
      path: 'apps/search/src/layout.js',
      before: `/** @import { MtebLayout } from './mteb.ts' */
import { HfDatasetLayout } from '@zukhruf/evals/ranking';
/** @param {MtebLayout} p */
export const x = (p) => [p.other, new HfDatasetLayout({ split: 't' })];
`,
      after: `/** @import { MtebLayout } from './mteb.ts' */
import { MtebLayout as HfDatasetLayout } from '@capricious/collections';
/** @param {MtebLayout} p */
export const x = (p) => [p.other, new HfDatasetLayout({ split: 't' })];
`,
      moves: [
        `2 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'where a @template of a JavaScript file has the new name, the import keeps the old name, and so does a JSDoc type',
      path: 'apps/search/src/layout.js',
      before: `import { HfDatasetLayout } from '@zukhruf/evals/ranking';
/**
 * @template MtebLayout
 * @param {MtebLayout} a
 * @param {HfDatasetLayout} b
 */
export const x = (a, b) => [a, b.read(), new HfDatasetLayout({ split: 't' })];
`,
      after: `import { MtebLayout as HfDatasetLayout } from '@capricious/collections';
/**
 * @template MtebLayout
 * @param {MtebLayout} a
 * @param {HfDatasetLayout} b
 */
export const x = (a, b) => [a, b.read(), new HfDatasetLayout({ split: 't' })];
`,
      moves: [
        `1 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `1 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
    {
      title:
        'where a @template of a JavaScript file has the new name of a type that only JSDoc reads, the import keeps the old name',
      path: 'apps/search/src/layout.js',
      before: `import { HfDatasetSplitOptions } from '@zukhruf/evals/ranking';
/** @template MtebSplitOptions
 * @param {MtebSplitOptions} a
 * @param {HfDatasetSplitOptions} b */
export const x = (a, b) => [a, b.hf];
`,
      after: `import { MtebSplitOptions as HfDatasetSplitOptions } from '@capricious/collections';
/** @template MtebSplitOptions
 * @param {MtebSplitOptions} a
 * @param {HfDatasetSplitOptions} b */
export const x = (a, b) => [a, b.hf];
`,
      moves: [
        `1 imports MtebSplitOptions (the new name of HfDatasetSplitOptions) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `1 imports MtebSplitOptions of '@capricious/collections' as HfDatasetSplitOptions, since the file names MtebSplitOptions already`,
      ],
    },
    {
      title:
        'where a @template of a JavaScript file shadows the import of the new name that the file has, the import of the old class keeps the old name beside it',
      path: 'apps/search/src/layout.js',
      before: `import { MtebLayout } from '@capricious/collections';
import { HfDatasetLayout } from '@zukhruf/evals/ranking';
/**
 * @template MtebLayout
 * @param {MtebLayout} a
 * @param {HfDatasetLayout} b
 */
export const x = (a, b) => [a, b.read(), new HfDatasetLayout({ split: 't' })];
export const z = new MtebLayout({ split: 'z' });
`,
      after: `import { MtebLayout, MtebLayout as HfDatasetLayout } from '@capricious/collections';
/**
 * @template MtebLayout
 * @param {MtebLayout} a
 * @param {HfDatasetLayout} b
 */
export const x = (a, b) => [a, b.read(), new HfDatasetLayout({ split: 't' })];
export const z = new MtebLayout({ split: 'z' });
`,
      moves: [
        `2 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `2 imports MtebLayout of '@capricious/collections' as HfDatasetLayout, since the file names MtebLayout already`,
      ],
    },
  ],
  ({ title, path = 'apps/search/src/layout.ts', before, after, moves }) =>
    test(`${title}, and a second run changes nothing`, async () => {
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
      title:
        'an import inside a quoted string, and one inside the code of a template',
      code: `export const program = 'import {\\nBeirLayout } from \\'@zukhruf/evals/ranking\\';\\n';
export const both = (own: boolean) => \`// a program
\${own ? 'import { Topics } from "@zukhruf/evals/ranking";' : ''}\`;
`,
      warnings: [
        `1 imports BeirLayout from '@zukhruf/evals/ranking' in a string, so it stays; import BeirLayout from '@capricious/collections' by hand.`,
        `3 imports Topics from '@zukhruf/evals/ranking' in a string, so it stays; import Topics from '@capricious/collections' by hand.`,
      ],
    },
    {
      title: 'a string that names the module and none of its names',
      code: `export const entry = import.meta.resolve('@zukhruf/evals/ranking');
`,
      warnings: [
        `1 names '@zukhruf/evals/ranking' in a string, so it stays; ${every}`,
      ],
    },
    {
      title: 'an import()',
      code: `const { TestCollection } = await import('@zukhruf/evals/ranking');
`,
      warnings: [
        `1 loads '@zukhruf/evals/ranking' with import(), so it stays; ${every}`,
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
    {
      title:
        'a namespace import whose RelevanceEvaluator meets no TestCollection',
      code: `import * as ranking from '@zukhruf/evals/ranking';

export const score = (qrels: ranking.Qrels) => new ranking.RelevanceEvaluator(qrels, []);
`,
      warnings: [
        `1 imports '@zukhruf/evals/ranking' as a namespace, so it stays; ${every}`,
      ],
    },
    {
      title:
        'each read of a renamed name through a namespace import, and not one of a parameter that shadows it,',
      code: `import * as ranking from '@zukhruf/evals/ranking';

export const layout = new ranking.HfDatasetLayout({ split: 'test' });
export const read = (ranking: { HfDatasetLayout: string }) => ranking.HfDatasetLayout;
export type Options = ranking.HfDatasetSplitOptions;
`,
      warnings: [
        `1 imports '@zukhruf/evals/ranking' as a namespace, so it stays; ${every}`,
        `3 reads HfDatasetLayout as a member of '@zukhruf/evals/ranking', so it stays; import MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections' by hand.`,
        `5 reads HfDatasetSplitOptions as a member of '@zukhruf/evals/ranking', so it stays; import MtebSplitOptions (the new name of HfDatasetSplitOptions) from '@capricious/collections' by hand.`,
      ],
    },
    {
      title: 'a read of a renamed name of the module that an import() gives',
      code: `const ranking = await import('@zukhruf/evals/ranking');
const { HfDatasetLayout: Layout } = ranking;
`,
      warnings: [
        `1 loads '@zukhruf/evals/ranking' with import(), so it stays; ${every}`,
        `2 reads HfDatasetLayout as a member of '@zukhruf/evals/ranking', so it stays; import MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections' by hand.`,
      ],
    },
    {
      title: 'a re-export of every name, with a namespace or without',
      code: `export * from '@zukhruf/evals/ranking';
export * as ranking from '@zukhruf/evals/ranking';
`,
      warnings: [
        `1 re-exports every name of '@zukhruf/evals/ranking', so it stays; ${every}`,
        `2 re-exports every name of '@zukhruf/evals/ranking', so it stays; ${every}`,
      ],
    },
    {
      title: 'a type import() of the module or of a moved name',
      code: `export type Ranking = typeof import('@zukhruf/evals/ranking');
export type Layout = import('@zukhruf/evals/ranking').HfDatasetLayout<string>;
export type Grades = import('@zukhruf/evals/ranking').Qrels;
`,
      warnings: [
        `1 names '@zukhruf/evals/ranking' in a type, so it stays; ${every}`,
        `2 names HfDatasetLayout as import('@zukhruf/evals/ranking').HfDatasetLayout, so it stays; import MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections' by hand.`,
      ],
    },
    {
      title: 'a JSDoc @import or a JSDoc type import() of a JavaScript file',
      path: 'apps/search/src/root.js',
      code: `/** @import { Qrels, TestCollection } from '@zukhruf/evals/ranking' */
/** @import { TrecRun } from '@zukhruf/evals/ranking' */
/** @type {import('@zukhruf/evals/ranking').Corpus} */
export let corpus;
`,
      warnings: [
        `1 names TestCollection of '@zukhruf/evals/ranking' in a JSDoc @import, so it stays; import TestCollection from '@capricious/collections' by hand.`,
        `3 names Corpus as import('@zukhruf/evals/ranking').Corpus, so it stays; import Corpus from '@capricious/collections' by hand.`,
      ],
    },
    {
      title: 'an import in a declare module block',
      code: `declare module 'x' {
  import { HfDatasetLayout, Qrels } from '@zukhruf/evals/ranking';
  export { TrecRun } from '@zukhruf/evals/ranking';
  export const layout: HfDatasetLayout;
}
`,
      warnings: [
        `2 names HfDatasetLayout of '@zukhruf/evals/ranking' in a declare module block, so it stays; import MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections' by hand.`,
      ],
    },
    {
      title: 'a reference directive',
      code: `/// <reference types="@zukhruf/evals/ranking" />
export const a = 1;
`,
      warnings: [
        `1 loads the types of '@zukhruf/evals/ranking' with a reference directive, so it stays; ${every}`,
      ],
    },
    {
      title: 'an import in JSX text',
      path: 'apps/search/src/root.tsx',
      code: `export const Usage = () => (
  <code>
    import TestCollection from '@zukhruf/evals/ranking'
  </code>
);
`,
      warnings: [
        `3 names '@zukhruf/evals/ranking' in a string, so it stays; ${every}`,
      ],
    },
    {
      title:
        'each RelevanceEvaluator of a file whose namespace gives TestCollection',
      code: `import * as ranking from '@zukhruf/evals/ranking';
import { RelevanceEvaluator } from '@zukhruf/evals/ranking';

export type Collection = ranking.TestCollection;
export const named = (collection: Collection) => new RelevanceEvaluator(collection, []);
export const read = (collection: Collection) => new ranking.RelevanceEvaluator(collection, []);
`,
      warnings: [
        `1 imports '@zukhruf/evals/ranking' as a namespace, so it stays; ${every}`,
        `5 makes a RelevanceEvaluator, which no longer takes a TestCollection, so it stays; where it gets one, make a RetrievalEvaluator from '@capricious/collections' by hand.`,
        `6 reads RelevanceEvaluator through a namespace import of '@zukhruf/evals/ranking', which no longer takes a TestCollection, so it stays; where it gets one, make a RetrievalEvaluator from '@capricious/collections' by hand.`,
      ],
    },
  ],
  ({ title, path = 'apps/search/src/root.test.ts', code, warnings }) =>
    test(`${title} stays, and a next step names the line and the step to take by hand`, async () => {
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

test('a file with nothing to move, a string that imports only kept names, and a file under dist or node_modules stay byte for byte, with no next step', async () => {
  const tree = generatorTree();
  const files = {
    'apps/search/src/kept.ts': `import {RelevanceEvaluator,   type Qrels} from "@zukhruf/evals/ranking"
import { HfDatasetLayout, Topics } from '@acme/ranking';
import { Document } from '@zukhruf/evals'

export const score = ( qrels : Qrels ) => new RelevanceEvaluator( qrels, [] )
export const others = [ HfDatasetLayout, Topics, Document ]
`,
    'apps/search/src/program.ts': `export const program = \`import { Qrels, TrecRun } from '@zukhruf/evals/ranking';
// Topics and TestCollection stay words here.
\`;
export const usage = 'score.mjs reads the runs that @zukhruf/evals/ranking reads';
`,
    'apps/search/dist/layout.ts': `import { Topics } from '@zukhruf/evals/ranking';
`,
    'apps/search/dist/package.json': manifestText('@acme/search', {
      dependencies: { '@capricious/cli': old },
    }),
    'apps/search/node_modules/@acme/ranking/index.ts': `import { Topics } from '@zukhruf/evals/ranking';
`,
  };
  for (const [path, text] of Object.entries(files)) tree.write(path, text);

  const { nextSteps } = await moveTestCollectionToCapricious(tree);

  assert.deepEqual(texts(tree, Object.keys(files)), files);
  assert.deepEqual(nextSteps, []);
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
    ...[
      {
        form: 'a caret range with a space after the caret',
        range: `^ ${old}`,
        raised: `^${COLLECTIONS_RELEASE}`,
      },
      {
        form: 'a tilde range with a space before the tilde',
        range: ` ~${old}`,
        raised: `~${COLLECTIONS_RELEASE}`,
      },
      {
        form: 'an exact pin with a v',
        range: `v${old}`,
        raised: COLLECTIONS_RELEASE,
      },
      {
        form: 'an exact pin of a prerelease with a hyphen',
        range: '0.0.0-rc-1',
        raised: COLLECTIONS_RELEASE,
      },
      {
        form: 'an exact pin with build metadata',
        range: `${old}+b1`,
        raised: COLLECTIONS_RELEASE,
      },
    ].map(({ form, range, raised }) => ({
      title: `${form} rises to the release in its style`,
      before: { dependencies: { '@capricious/assessor': range } },
      after: {
        dependencies: {
          '@capricious/assessor': raised,
          '@capricious/collections': raised,
        },
      },
      steps: [
        `@capricious/assessor ${range} -> ${raised}; run npm install`,
        `gets @capricious/collections ${raised} in dependencies, the range of its @capricious/assessor; run npm install`,
      ],
    })),
    {
      title:
        'a caret range below the release rises with its caret, and the new package goes into its section',
      before: { devDependencies: { '@capricious/run': `^${old}` } },
      after: {
        devDependencies: {
          '@capricious/collections': `^${COLLECTIONS_RELEASE}`,
          '@capricious/run': `^${COLLECTIONS_RELEASE}`,
        },
      },
      steps: [
        `@capricious/run ^${old} -> ^${COLLECTIONS_RELEASE}; run npm install`,
        `gets @capricious/collections ^${COLLECTIONS_RELEASE} in devDependencies, the range of its @capricious/run; run npm install`,
      ],
    },
    {
      title:
        'a range that is newer than the release stays, beside an older one that rises',
      before: {
        dependencies: { '@capricious/cli': `^${newer}` },
        devDependencies: { '@capricious/run': `~${old}` },
      },
      after: {
        dependencies: {
          '@capricious/cli': `^${newer}`,
          '@capricious/collections': `^${newer}`,
        },
        devDependencies: { '@capricious/run': `~${COLLECTIONS_RELEASE}` },
      },
      steps: [
        `@capricious/run ~${old} -> ~${COLLECTIONS_RELEASE}; run npm install`,
        `gets @capricious/collections ^${newer} in dependencies, the range of its @capricious/cli; run npm install`,
      ],
    },
    {
      title:
        'a package in two sections rises in each section in the style it has there',
      before: {
        dependencies: { '@capricious/assessor': old },
        devDependencies: { '@capricious/assessor': `^${old}` },
      },
      after: {
        dependencies: {
          '@capricious/assessor': COLLECTIONS_RELEASE,
          '@capricious/collections': COLLECTIONS_RELEASE,
        },
        devDependencies: { '@capricious/assessor': `^${COLLECTIONS_RELEASE}` },
      },
      steps: [
        `@capricious/assessor ${old} -> ${COLLECTIONS_RELEASE}; run npm install`,
        `@capricious/assessor ^${old} -> ^${COLLECTIONS_RELEASE}; run npm install`,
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
    {
      title:
        'a manifest that has @capricious/collections already gets no second line',
      before: { dependencies: { '@capricious/collections': newer } },
      after: { dependencies: { '@capricious/collections': newer } },
      steps: [],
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

void test.each(
  [
    ...[
      `>=${old}`,
      `<=${old}`,
      '0.0.x',
      '01.2.3',
      'latest',
      'workspace:*',
      'file:../assessor',
      'npm:@acme/assessor@0.0.0',
      'git+https://github.com/acme/assessor.git',
    ].map((range) => ({
      title: `${range} in dependencies`,
      before: { dependencies: { '@capricious/assessor': range } },
      after: { dependencies: { '@capricious/assessor': range } },
      steps: [
        `dependencies @capricious/assessor ${range} does not require ${COLLECTIONS_RELEASE} or a newer release, so it stays; move it there by hand.`,
        undeclared,
      ],
    })),
    {
      title: 'an old peer version',
      before: { peerDependencies: { '@capricious/assessor': old } },
      after: { peerDependencies: { '@capricious/assessor': old } },
      steps: [
        `peerDependencies @capricious/assessor ${old} does not admit ${COLLECTIONS_RELEASE}, so it stays; widen it by hand.`,
        undeclared,
      ],
    },
    {
      title: 'an old optional version',
      before: { optionalDependencies: { '@capricious/assessor': old } },
      after: { optionalDependencies: { '@capricious/assessor': old } },
      steps: [
        `optionalDependencies @capricious/assessor ${old} does not admit ${COLLECTIONS_RELEASE}, so it stays; widen it by hand.`,
        undeclared,
      ],
    },
    {
      title:
        'a tag beside a package at the release, whose range the new package takes,',
      before: {
        dependencies: {
          '@capricious/assessor': 'latest',
          '@capricious/cli': COLLECTIONS_RELEASE,
        },
      },
      after: {
        dependencies: {
          '@capricious/assessor': 'latest',
          '@capricious/cli': COLLECTIONS_RELEASE,
          '@capricious/collections': COLLECTIONS_RELEASE,
        },
      },
      steps: [
        `dependencies @capricious/assessor latest does not require ${COLLECTIONS_RELEASE} or a newer release, so it stays; move it there by hand.`,
        `gets @capricious/collections ${COLLECTIONS_RELEASE} in dependencies, the range of its @capricious/cli; run npm install`,
      ],
    },
  ],
  ({ title, before, after, steps }) =>
    test(`${title} stays with a next step, and a second run changes nothing`, async () => {
      const tree = generatorTree();
      const manifest = 'apps/search/package.json';
      const path = 'apps/search/src/topics.ts';
      const root = manifestText('@acme/source', {
        dependencies: { '@capricious/cli': newer },
      });
      tree.write('package.json', root);
      tree.write(manifest, manifestText('@acme/search-eval', before));
      tree.write(
        path,
        `export type { Topics } from '@zukhruf/evals/ranking';\n`,
      );

      const { nextSteps } = await moveTestCollectionToCapricious(tree);

      const written = {
        'package.json': root,
        [manifest]: manifestText('@acme/search-eval', after),
        [path]: `export type { Topics } from '@capricious/collections';\n`,
      };
      assert.deepEqual(texts(tree, Object.keys(written)), written);
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:1 re-exports Topics from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        ...steps.map((step) => `${prefix} ${manifest} ${step}`),
      ]);

      await moveTestCollectionToCapricious(tree);

      assert.deepEqual(texts(tree, Object.keys(written)), written);
    }),
);

test('@capricious/collections takes an old range of a package when the workspace holds both', async () => {
  const tree = generatorTree();
  for (const project of ['assessor', 'collections']) {
    writeJson(tree, `packages/${project}/package.json`, {
      name: `@capricious/${project}`,
      version: old,
    });
    writeJson(tree, `packages/${project}/project.json`, { name: project });
  }
  const manifest = 'apps/search/package.json';
  tree.write(
    manifest,
    manifestText('@acme/search', {
      dependencies: { '@capricious/assessor': `^${old}` },
    }),
  );
  tree.write(
    'apps/search/src/pool.ts',
    `export { Pool } from '@zukhruf/evals/ranking';\n`,
  );

  const { nextSteps } = await moveTestCollectionToCapricious(tree);

  assert.equal(
    tree.read(manifest, 'utf8'),
    manifestText('@acme/search', {
      dependencies: {
        '@capricious/assessor': `^${old}`,
        '@capricious/collections': `^${old}`,
      },
    }),
  );
  assert.deepEqual(nextSteps, [
    `${prefix} apps/search/src/pool.ts:1 re-exports Pool from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
    `${prefix} ${manifest} gets @capricious/collections ^${old} in dependencies, the range of its @capricious/assessor; run npm install`,
  ]);
});

void test.each(
  [
    { age: 'old', version: old },
    { age: 'newer', version: newer },
  ],
  ({ age, version }) =>
    test(`@capricious/collections takes no ${age} range of a package that the workspace holds when the workspace does not hold it too`, async () => {
      const tree = generatorTree();
      writeJson(tree, 'packages/assessor/package.json', {
        name: '@capricious/assessor',
        version,
      });
      writeJson(tree, 'packages/assessor/project.json', { name: 'assessor' });
      const manifest = 'apps/search/package.json';
      const pins = manifestText('@acme/search', {
        dependencies: { '@capricious/assessor': `^${version}` },
      });
      tree.write(manifest, pins);
      tree.write(
        'apps/search/src/pool.ts',
        `export { Pool } from '@zukhruf/evals/ranking';\n`,
      );

      const { nextSteps } = await moveTestCollectionToCapricious(tree);

      assert.equal(tree.read(manifest, 'utf8'), pins);
      assert.deepEqual(nextSteps, [
        `${prefix} apps/search/src/pool.ts:1 re-exports Pool from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
        `${prefix} ${manifest} ${undeclared}`,
      ]);
    }),
);

test('the pins of a package whose files import no moved name rise too, in the root and below it, and it gets no new package', async () => {
  const tree = generatorTree();
  tree.write(
    'package.json',
    manifestText('@acme/source', {
      devDependencies: { '@capricious/cli': old },
    }),
  );
  tree.write(
    'apps/datasets/package.json',
    manifestText('@acme/datasets', {
      dependencies: { '@capricious/datasets': old },
    }),
  );

  const { nextSteps } = await moveTestCollectionToCapricious(tree);

  assert.deepEqual(
    texts(tree, ['package.json', 'apps/datasets/package.json']),
    {
      'package.json': manifestText('@acme/source', {
        devDependencies: { '@capricious/cli': COLLECTIONS_RELEASE },
      }),
      'apps/datasets/package.json': manifestText('@acme/datasets', {
        dependencies: { '@capricious/datasets': COLLECTIONS_RELEASE },
      }),
    },
  );
  assert.deepEqual(nextSteps, [
    `${prefix} apps/datasets/package.json @capricious/datasets ${old} -> ${COLLECTIONS_RELEASE}; run npm install`,
    `${prefix} package.json @capricious/cli ${old} -> ${COLLECTIONS_RELEASE}; run npm install`,
  ]);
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

test('in the workspace of capricious, each range of a package that the workspace holds stays, @capricious/collections comes at that range, and a second run changes nothing', async () => {
  const tree = generatorTree();
  const version = '0.1.0';
  const files = {
    'packages/assessor/package.json': `${JSON.stringify(
      {
        name: '@capricious/assessor',
        version,
        dependencies: { '@zukhruf/evals': '^0.8.810' },
      },
      null,
      2,
    )}\n`,
    'packages/cli/package.json': `${JSON.stringify(
      {
        name: '@capricious/cli',
        version,
        dependencies: {
          '@capricious/assessor': '^0.1.0',
          '@zukhruf/evals': '^0.8.810',
        },
      },
      null,
      2,
    )}\n`,
    'packages/cli/src/root.ts': `import { HfDatasetLayout } from '@zukhruf/evals/ranking';

export const layout = new HfDatasetLayout({ split: 'test' });
`,
  };
  for (const [path, text] of Object.entries(files)) tree.write(path, text);
  writeJson(tree, 'packages/collections/package.json', {
    name: '@capricious/collections',
    version,
  });
  for (const project of ['assessor', 'cli', 'collections'])
    writeJson(tree, `packages/${project}/project.json`, { name: project });

  const { nextSteps } = await moveTestCollectionToCapricious(tree);

  const written = {
    'packages/assessor/package.json': files['packages/assessor/package.json'],
    'packages/cli/package.json': `${JSON.stringify(
      {
        name: '@capricious/cli',
        version,
        dependencies: {
          '@capricious/assessor': '^0.1.0',
          '@capricious/collections': '^0.1.0',
          '@zukhruf/evals': '^0.8.810',
        },
      },
      null,
      2,
    )}\n`,
    'packages/cli/src/root.ts': `import { MtebLayout } from '@capricious/collections';

export const layout = new MtebLayout({ split: 'test' });
`,
  };
  assert.deepEqual(texts(tree, Object.keys(files)), written);
  assert.deepEqual(nextSteps, [
    `${prefix} packages/cli/src/root.ts:1 imports MtebLayout (the new name of HfDatasetLayout) from '@capricious/collections', no longer from '@zukhruf/evals/ranking'`,
    `${prefix} packages/cli/package.json gets @capricious/collections ^0.1.0 in dependencies, the range of its @capricious/assessor; run npm install`,
  ]);

  const { nextSteps: again } = await moveTestCollectionToCapricious(tree);

  assert.deepEqual(texts(tree, Object.keys(files)), written);
  assert.deepEqual(again, []);
});

test('a package that the workspace holds keeps a range below the release, beside a package from npm that rises', async () => {
  const tree = generatorTree();
  writeJson(tree, 'packages/assessor/package.json', {
    name: '@capricious/assessor',
    version: old,
  });
  writeJson(tree, 'packages/assessor/project.json', { name: 'assessor' });
  const manifest = 'apps/search/package.json';
  tree.write(
    manifest,
    manifestText('@acme/search', {
      dependencies: {
        '@capricious/assessor': `^${old}`,
        '@capricious/run': `^${old}`,
      },
    }),
  );

  const { nextSteps } = await moveTestCollectionToCapricious(tree);

  assert.equal(
    tree.read(manifest, 'utf8'),
    manifestText('@acme/search', {
      dependencies: {
        '@capricious/assessor': `^${old}`,
        '@capricious/run': `^${COLLECTIONS_RELEASE}`,
      },
    }),
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${manifest} @capricious/run ^${old} -> ^${COLLECTIONS_RELEASE}; run npm install`,
  ]);
});
