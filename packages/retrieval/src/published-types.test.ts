import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { Command, ExitError } from '@zukhruf/process';

const root = join(import.meta.dirname, '..');
const fixture = join(root, 'type-tests');

/**
 * Compiles type-tests with the TypeScript that builds the package. The test
 * target builds dist first, so the fixture reads the declarations a consumer
 * installs, not src: declaration emit writes a private field without its
 * type, so a class can be sound in src and unsound in dist.
 */
const compile = async (): Promise<string> => {
  const tsc = join(
    dirname(
      createRequire(import.meta.url).resolve('@typescript/native/package.json'),
    ),
    'bin',
    'tsc',
  );
  const run = await new Command(
    process.execPath,
    [tsc, '--project', fixture, '--pretty', 'false', '--listFiles'],
    { env: process.env, clock: globalThis, cwd: root },
  ).run();
  // tsc exits non-zero when it reports an error, as the fixture expects.
  if (run.exitCode === undefined) throw new ExitError('tsc', run);
  return run.stdout;
};

test('a consumer of the built declarations gets exactly the errors marked in type-tests: a host-typed FusionRetriever, PostprocessingRetriever, RerankRetriever or EmbeddingRerankRetriever does not widen to a plain one, each retriever of a fusion carries its weight in its entry and the record holds at least one name and none with a colon, a score fusion takes only retrievers and docs that give scores, in a FusionRetriever, a MultiQueryRetriever and the fusion itself, the passage type keeps live passages from stored ones and checks the metadata and the filter, also inside a composition generic over its passages, and a reader narrows a comparison by its field, and the built-in postprocessors and fusions take the passage type of the retriever while a host postprocessor of one passage type and a host fusion over ids need no assertion, a PostprocessingRetriever gives the kind of its retriever and takes a rankWindowSize only with a postprocessor to run on the window, the built-in postprocessors keep it, a host postprocessor of order only does not go over a scored retriever nor one that reads scores over a list of order only, and a RerankRetriever gives scores over a list of order only, and every async port takes signal, not abortSignal, and each keyword retriever takes a required match, which takes only the keyword index of its own engine and only the options it reads, with no index or operator option on the retriever, and each embedding retriever of SQLite, Postgres or SQL Server takes only a vector search of its own engine, and a score threshold is an option of each embedding retriever and of RerankRetriever, never of a call, and a rerank or a fusion keeps every field of a host item but its score, Rescored<RankedPassage<P>> being ScoredPassage<P> both ways, and a fusion gives the common item of its retrievers, so items that differ in fields of their own fuse once one retriever is annotated as their union, which keeps the checks of the names, and a Collapse takes the null policies collapse and expand only, and so does a FieldCollapse, whose group score is SumScore only over keyword scores and only at its first level, an engine retriever takes a grouping only on fields of its passages, a head carries a collapse typed by its fields and a plain item none, and a host grouping names only fields of its passages and puts only fragments in its SQL, and on SQLite, Postgres and SQL Server an exact search takes no sum and HnswSearch and ApproximateSearch take one FieldCollapse of MaxScore and no chain, host grouping or host group score, and a head carries innerHits only under an InnerHits, with no hits under size 0, an InnerHits is the outermost grouping, under no FieldCollapse or InnerHits, and collapses its members only on a field of the passages, and a fusion of heads compiles only when every retriever groups on one single-valued outermost field whose passages without a value make one group, with no InnerHits, never beside a plain retriever, also inside a composition generic over its metadata and over metadata with an index signature, and UngroupRetriever takes only a grouped retriever and gives its heads as plain items that fuse beside plain ones, and SqliteBM25Retriever takes k1 and b only as numbers, and a SQLite match gives its hits as an FTS5 query and the count of its phrases that score, never as SQL, and its column weights only as numbers, and a collapse cell, the keys of a host grouping and the head of a host state their null policy, two retrievers of different null policies do not fuse, and the grouping SQL holds the scale that a group score takes, and a retriever, a postprocessor and a passage store declare their unavailable errors, each class with a name of its own, so a missing property, Error, TypeError and DOMException do not compile', async () => {
  // Arrange
  const source = await readFile(join(fixture, 'published-types.ts'), 'utf8');
  const expected = source
    .split('\n')
    .flatMap((line, index) =>
      [...line.matchAll(/\/\/ (TS\d+)$/g)].map(
        ([, code = '']) => `type-tests/published-types.ts:${index + 1} ${code}`,
      ),
    );

  // Act
  const stdout = await compile();

  // Assert
  // Every error tsc reports, in any file or in none.
  const errors = [
    ...stdout.matchAll(/^(?:(.+?)\((\d+),\d+\): )?error (TS\d+):/gm),
  ].map(([, file = '', line = '', error = '']) => `${file}:${line} ${error}`);
  const files = stdout.split('\n').filter((line) => line.startsWith(root));
  assert.equal(expected.length, 216, 'the fixture marks its 216 errors');
  assert.deepEqual(errors, expected);
  assert.ok(files.includes(join(root, 'dist', 'index.d.ts')));
  assert.deepEqual(
    files.filter((file) => file.startsWith(join(root, 'src'))),
    [],
  );
});
