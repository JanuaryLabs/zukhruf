import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { test } from '@zukhruf/parameterized-test';

import { pairs } from '../testing/pairs.ts';
import { BeirQrels, JsonQrels, type Qrels, TrecQrels } from './index.ts';

// ../fixtures/test-collections/expected.json holds what pytrec_eval 0.5.11's
// parse_qrel, ranx 0.3.21's Qrels.from_file and BEIR 2.2.0's GenericDataLoader
// read from the files of the fixture folder; generate.py makes it. A mapping is
// a list of [key, value] pairs, so its order survives. ranx sorts the documents
// of a query by their grade, so only pytrec_eval and BEIR keep the order of the
// file.
const grades = pairs(pairs(z.number()));
type Grades = z.infer<typeof grades>;

const folder = join(import.meta.dirname, '../fixtures/test-collections');
const expected = z
  .object({
    versions: z.record(z.string(), z.string()),
    'inputs/qrels.txt': z.strictObject({ pytrec_eval: grades, ranx: grades }),
    'ranx/qrels.json': grades,
    'written/qrels.txt': z.strictObject({ pytrec_eval: grades, ranx: grades }),
    'written/qrels.json': grades,
    'inputs/beir': z.object({ qrels: grades }),
    'written/beir': z.object({ qrels: grades }),
  })
  .parse(JSON.parse(readFileSync(join(folder, 'expected.json'), 'utf8')));
const file = (path: string) => readFileSync(join(folder, path), 'utf8');

const asJson = (queries: Grades) =>
  Object.fromEntries(
    queries.map(([query, documents]) => [query, Object.fromEntries(documents)]),
  );

test('the fixture was made with the leaders that the golden tests name', () => {
  assert.deepEqual(expected.versions, {
    beir: '2.2.0',
    'pytrec-eval-terrier': '0.5.11',
    ranx: '0.3.21',
  });
});

test('trecQrels.parse reads TREC qrels with tabs, runs of spaces, CRLF, a sign and a negative grade as pytrec_eval and ranx read them', () => {
  const qrels = new TrecQrels().parse(file('inputs/qrels.txt'));

  const { pytrec_eval, ranx } = expected['inputs/qrels.txt'];
  assert.deepEqual(
    [...qrels.queries],
    pytrec_eval.map(([query]) => query),
  );
  for (const [query, documents] of pytrec_eval)
    assert.deepEqual([...qrels.case(query).expected], documents);
  assert.deepEqual(JSON.parse(new JsonQrels().stringify(qrels)), asJson(ranx));
});

test('jsonQrels.parse reads the qrels JSON that ranx Qrels.save wrote as ranx reads it', () => {
  const qrels = new JsonQrels().parse(file('ranx/qrels.json'));

  assert.deepEqual(
    JSON.parse(new JsonQrels().stringify(qrels)),
    asJson(expected['ranx/qrels.json']),
  );
});

test("beirQrels.parse reads the qrels of a BEIR folder as BEIR's GenericDataLoader reads them", () => {
  const qrels = new BeirQrels().parse(file('inputs/beir/qrels/test.tsv'));

  const loaded = expected['inputs/beir'].qrels;
  assert.deepEqual(
    [...qrels.queries].map((query) => [query, [...qrels.case(query).expected]]),
    loaded,
  );
});

test("beirQrels.stringify writes text that BEIR's GenericDataLoader reads back to the same grades", () => {
  const qrels = new BeirQrels().parse(file('inputs/beir/qrels/test.tsv'));

  const text = new BeirQrels().stringify(qrels);

  assert.equal(text, file('written/beir/qrels/test.tsv'));
  assert.deepEqual(
    asJson(expected['written/beir'].qrels),
    JSON.parse(new JsonQrels().stringify(qrels)),
  );
});

void test.each(
  [
    {
      writer: 'trecQrels.stringify',
      path: 'written/qrels.txt',
      write: (qrels: Qrels) => new TrecQrels().stringify(qrels),
      leaders: [
        expected['written/qrels.txt'].pytrec_eval,
        expected['written/qrels.txt'].ranx,
      ],
    },
    {
      writer: 'jsonQrels.stringify',
      path: 'written/qrels.json',
      write: (qrels: Qrels) => new JsonQrels().stringify(qrels),
      leaders: [expected['written/qrels.json']],
    },
  ],
  ({ writer, path, write, leaders }) =>
    test(`${writer} writes text that the leaders read back to the same grades`, () => {
      const qrels = new TrecQrels().parse(file('inputs/qrels.txt'));

      const text = write(qrels);

      assert.equal(text, file(path));
      for (const read of leaders)
        assert.deepEqual(
          asJson(read),
          JSON.parse(new JsonQrels().stringify(qrels)),
        );
    }),
);
