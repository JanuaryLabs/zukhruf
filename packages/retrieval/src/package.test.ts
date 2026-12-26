import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { Command, ExitError } from '@zukhruf/process';

/**
 * A consumer imports the package by its name, so this test does too: a child
 * process resolves each path through the exports of package.json, the way an
 * installed copy resolves it.
 */
const run = async (source: string): Promise<unknown> => {
  const consumer = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { env: process.env, clock: globalThis },
  ).run();
  if (consumer.exitCode !== 0) throw new ExitError('the consumer', consumer);
  return JSON.parse(consumer.stdout);
};

test('a consumer imports each subpath by its package name, and the package depends at run time only on ai, pgvector, @zukhruf/async, @zukhruf/errors, @zukhruf/model-middleware, @zukhruf/sql, @zukhruf/statistics and @zukhruf/vectors', async () => {
  // Act
  const result = await run(`
    const core = await import('@zukhruf/retrieval');
    const { ApproximateSearchUnavailableError, ModelMismatchError, PassageGapError, VectorMissingError } = core;
    const { AndMatch, CommonTermsMatch, MemoryExactSearch, OrMatch, SqliteBM25Retriever, SqliteEmbeddingRetriever, SqliteExactSearch, SqliteKeywordIndex, SqlitePassageStore, SqlitePassageVectors } = await import('@zukhruf/retrieval/sqlite');
    const { AllWords, DropMostFrequent, HnswSearch, PgvectorEmbeddingRetriever, PgvectorExactSearch, PgvectorKeywordRetriever, PostgresKeywordIndex, PostgresPassageStore, PostgresPassageVectors } = await import('@zukhruf/retrieval/postgres');
    const { ApproximateSearch, ContainsAll, ContainsAny, ExactSearch, FreeText, SqlServerEmbeddingRetriever, SqlServerKeywordIndex, SqlServerKeywordRetriever, SqlServerPassageStore, SqlServerPassageVectors } = await import('@zukhruf/retrieval/sqlserver');
    const { default: manifest } = await import('@zukhruf/retrieval/package.json', { with: { type: 'json' } });
    console.log(JSON.stringify({
      modelMismatch: new ModelMismatchError(
        { provider: 'openai', modelId: 'a' },
        { provider: 'openai', modelId: 'b' },
      ).name,
      vectorMissing: new VectorMissingError('p').name,
      passageGap: new PassageGapError('s', 1, 2).name,
      approximateSearchUnavailable: new ApproximateSearchUnavailableError({ cause: new Error('102') }).name,
      retrievers: [core.EmbeddingRerankRetriever, core.FusionRetriever, core.HydeRetriever, core.MultiQueryRetriever, core.RerankRetriever, core.UngroupRetriever].map((type) => type.name),
      fusions: [core.RankFusion, core.ScoreFusion].map((type) => type.name),
      strategies: [core.arithmeticMean, core.distributionBased, core.max, core.minMax, core.none, core.reciprocalRank, core.sum].map((strategy) => strategy.name),
      groupings: [core.FieldCollapse, core.InnerHits, core.MaxScore, core.SumScore].map((type) => type.name),
      postprocessors: [core.Collapse, core.ContextWindow, core.LongContextReorder, core.MaximalMarginalRelevance, core.PostprocessingRetriever].map((type) => type.name),
      sqlite: [AndMatch, CommonTermsMatch, MemoryExactSearch, OrMatch, SqliteBM25Retriever, SqliteEmbeddingRetriever, SqliteExactSearch, SqliteKeywordIndex, SqlitePassageStore, SqlitePassageVectors].map((type) => type.name),
      postgres: [AllWords, DropMostFrequent, HnswSearch, PgvectorEmbeddingRetriever, PgvectorExactSearch, PgvectorKeywordRetriever, PostgresKeywordIndex, PostgresPassageStore, PostgresPassageVectors].map((type) => type.name),
      sqlserver: [ApproximateSearch, ContainsAll, ContainsAny, ExactSearch, FreeText, SqlServerEmbeddingRetriever, SqlServerKeywordIndex, SqlServerKeywordRetriever, SqlServerPassageStore, SqlServerPassageVectors].map((type) => type.name),
      postgresConditions: Object.keys(manifest.exports['./postgres']),
      sqlserverConditions: Object.keys(manifest.exports['./sqlserver']),
      dependencies: Object.keys(manifest.dependencies ?? {}),
    }));
  `);

  // Assert
  assert.deepEqual(result, {
    modelMismatch: 'ModelMismatchError',
    vectorMissing: 'VectorMissingError',
    passageGap: 'PassageGapError',
    approximateSearchUnavailable: 'ApproximateSearchUnavailableError',
    retrievers: [
      'EmbeddingRerankRetriever',
      'FusionRetriever',
      'HydeRetriever',
      'MultiQueryRetriever',
      'RerankRetriever',
      'UngroupRetriever',
    ],
    fusions: ['RankFusion', 'ScoreFusion'],
    strategies: [
      'arithmeticMean',
      'distributionBased',
      'max',
      'minMax',
      'none',
      'reciprocalRank',
      'sum',
    ],
    groupings: ['FieldCollapse', 'InnerHits', 'MaxScore', 'SumScore'],
    postprocessors: [
      'Collapse',
      'ContextWindow',
      'LongContextReorder',
      'MaximalMarginalRelevance',
      'PostprocessingRetriever',
    ],
    sqlite: [
      'AndMatch',
      'CommonTermsMatch',
      'MemoryExactSearch',
      'OrMatch',
      'SqliteBM25Retriever',
      'SqliteEmbeddingRetriever',
      'SqliteExactSearch',
      'SqliteKeywordIndex',
      'SqlitePassageStore',
      'SqlitePassageVectors',
    ],
    postgres: [
      'AllWords',
      'DropMostFrequent',
      'HnswSearch',
      'PgvectorEmbeddingRetriever',
      'PgvectorExactSearch',
      'PgvectorKeywordRetriever',
      'PostgresKeywordIndex',
      'PostgresPassageStore',
      'PostgresPassageVectors',
    ],
    sqlserver: [
      'ApproximateSearch',
      'ContainsAll',
      'ContainsAny',
      'ExactSearch',
      'FreeText',
      'SqlServerEmbeddingRetriever',
      'SqlServerKeywordIndex',
      'SqlServerKeywordRetriever',
      'SqlServerPassageStore',
      'SqlServerPassageVectors',
    ],
    postgresConditions: ['@zukhruf/source', 'types', 'import', 'default'],
    sqlserverConditions: ['@zukhruf/source', 'types', 'import', 'default'],
    dependencies: [
      '@zukhruf/async',
      '@zukhruf/errors',
      '@zukhruf/model-middleware',
      '@zukhruf/sql',
      '@zukhruf/statistics',
      '@zukhruf/vectors',
      'ai',
      'pgvector',
    ],
  });
});

test('the built package imports only node built-ins, its dependencies and its own files at run time', async () => {
  // Arrange
  const dist = join(import.meta.dirname, '..', 'dist');
  const files = (await readdir(dist, { recursive: true })).filter((file) =>
    file.endsWith('.js'),
  );

  // Act
  const specifiers = new Set<string>();
  for (const file of files) {
    const source = await readFile(join(dist, file), 'utf8');
    for (const match of source.matchAll(
      /\b(?:from|import)\s*(?:\(\s*)?['"]([^'"]+)['"]/g,
    ))
      specifiers.add(match[1] ?? '');
  }

  // Assert
  assert.ok(
    specifiers.has('./model-mismatch-error.js'),
    'the scan found no imports',
  );
  assert.deepEqual(
    [...specifiers]
      .filter(
        (specifier) =>
          !specifier.startsWith('node:') && !specifier.startsWith('.'),
      )
      .toSorted(),
    [
      '@zukhruf/async',
      '@zukhruf/errors',
      '@zukhruf/model-middleware/calls',
      '@zukhruf/sql/postgres',
      '@zukhruf/sql/sqlite',
      '@zukhruf/sql/sqlserver',
      '@zukhruf/statistics',
      '@zukhruf/vectors',
      '@zukhruf/vectors/sqlite',
      '@zukhruf/vectors/sqlserver',
      'ai',
      'pgvector',
    ],
  );
});
