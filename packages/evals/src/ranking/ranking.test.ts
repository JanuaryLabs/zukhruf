import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Ratio, type Scorer } from '../index.ts';
import { QrelsCase, type Ranking, RankingComparer } from './index.ts';

void test('ids holds the ranked ids in their order, each beside its grade', () => {
  const testCase = new QrelsCase({
    expected: new Map([
      ['d1', 2],
      ['d3', 0],
    ]),
    weight: 1,
  });

  const ranking = new RankingComparer().compare(['d3', 'd2', 'd1'], testCase);

  assert.deepEqual(ranking.ids, ['d3', 'd2', 'd1']);
  assert.deepEqual(ranking.grades, [0, undefined, 2]);
});

void test('ids of the condensed list stay beside their grades once judgedOnly drops the unjudged documents', () => {
  const testCase = new QrelsCase({
    expected: new Map([
      ['d1', 2],
      ['d3', 0],
      ['d4', -1],
    ]),
    weight: 1,
  });
  const ranking = new RankingComparer().compare(
    ['d4', 'd3', 'd2', 'd1'],
    testCase,
  );

  const condensed = ranking.judgedOnly();

  assert.deepEqual(condensed.ids, ['d3', 'd1']);
  assert.deepEqual(condensed.grades, [0, 2]);
});

void test('qrels gives the judged documents of the query and their grades, also those the list does not hold', () => {
  const testCase = new QrelsCase({
    expected: new Map([
      ['d1', 2],
      ['d3', 0],
      ['d9', 1],
    ]),
    weight: 1,
  });

  const ranking = new RankingComparer().compare(['d1', 'd2'], testCase);

  assert.deepEqual(
    [...ranking.qrels],
    [
      ['d1', 2],
      ['d3', 0],
      ['d9', 1],
    ],
  );
});

void test('a measure of a host counts the places of one source in the top k at a grade, from ids and grades alone', () => {
  // Places in the first k whose grade is level or more and whose id starts
  // with the source, of k.
  class UsefulFrom implements Scorer<Ranking> {
    readonly higherIsBetter = true;
    readonly #k: number;
    readonly #level: number;
    readonly #source: string;
    constructor(options: { k: number; level: number; source: string }) {
      this.#k = options.k;
      this.#level = options.level;
      this.#source = options.source;
    }
    score(ranking: Ranking): Ratio {
      const count = ranking.ids
        .slice(0, this.#k)
        .filter(
          (id, place) =>
            id.startsWith(this.#source) &&
            (ranking.grades[place] ?? -1) >= this.#level,
        ).length;
      return new Ratio(count, this.#k);
    }
  }
  const testCase = new QrelsCase({
    expected: new Map([
      ['pubmed:1', 2],
      ['wiki:1', 2],
      ['pubmed:2', 1],
      ['pubmed:3', 2],
    ]),
    weight: 1,
  });
  const ranking = new RankingComparer().compare(
    ['pubmed:1', 'wiki:1', 'pubmed:2', 'pubmed:4', 'pubmed:3'],
    testCase,
  );

  const ratio = new UsefulFrom({ k: 4, level: 2, source: 'pubmed:' }).score(
    ranking,
  );

  assert.deepEqual(ratio, new Ratio(1, 4));
});
