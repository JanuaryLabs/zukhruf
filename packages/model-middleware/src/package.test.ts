import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';

/**
 * A consumer imports the package by its name, so this test does too: a child
 * process resolves each path through the exports of package.json, the way an
 * installed copy resolves it.
 */
const run = async (
  source: string,
  env: Record<string, string> = {},
): Promise<unknown> => {
  const consumer = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { env: { ...process.env, ...env }, clock: globalThis },
  ).run();
  if (consumer.exitCode !== 0) throw new ExitError('the consumer', consumer);
  return JSON.parse(consumer.stdout);
};

test('a consumer imports each subpath by its package name, the package declares ai for /calls and @zukhruf/database for the store, and @opentelemetry/api is an optional peer for /opentelemetry', async () => {
  // Act
  const result = await run(`
    const root = await import('@zukhruf/model-middleware');
    const { DatabaseSync } = await import('node:sqlite');
    const { SqliteDatabase } = await import('@zukhruf/database/sqlite');
    const calls = await import('@zukhruf/model-middleware/calls');
    const opentelemetry = await import('@zukhruf/model-middleware/opentelemetry');
    const { default: manifest } = await import('@zukhruf/model-middleware/package.json', { with: { type: 'json' } });
    const store = new root.ModelCacheStore(new SqliteDatabase(new DatabaseSync(':memory:')), { table: 'model_cache' });
    console.log(JSON.stringify({
      root: Object.keys(root).toSorted(),
      middlewares: [
        root.embeddingCacheMiddleware({ store }),
        root.rerankingCacheMiddleware({ store }),
        root.cacheMiddleware({ store }),
        root.decisionCacheMiddleware({ store }),
        root.imageCacheMiddleware({ store }),
        root.speechCacheMiddleware({ store }),
        root.transcriptionCacheMiddleware({ store }),
      ].map(({ specificationVersion }) => specificationVersion),
      calls: Object.keys(calls).toSorted(),
      opentelemetry: Object.keys(opentelemetry).toSorted(),
      dependencies: Object.keys(manifest.dependencies ?? {}),
      peerDependencies: manifest.peerDependencies,
      peerDependenciesMeta: manifest.peerDependenciesMeta,
    }));
  `);

  // Assert
  assert.deepEqual(result, {
    root: [
      'BudgetExceededError',
      'CoalescingWarning',
      'ModelCacheStore',
      'UsageBudget',
      'budgetMiddleware',
      'cacheMiddleware',
      'coalescingMiddleware',
      'decisionBatchingMiddleware',
      'decisionBudgetMiddleware',
      'decisionCacheMiddleware',
      'decisionFallbackMiddleware',
      'decisionRateLimitMiddleware',
      'decisionTimeoutMiddleware',
      'decisionTruncationMiddleware',
      'defaultDecisionSettingsMiddleware',
      'defaultExtractionSettingsMiddleware',
      'defaultImageSettingsMiddleware',
      'defaultRerankingSettingsMiddleware',
      'defaultSpeechSettingsMiddleware',
      'defaultTranscriptionSettingsMiddleware',
      'embeddingBatchingMiddleware',
      'embeddingBudgetMiddleware',
      'embeddingCacheMiddleware',
      'embeddingInstructionMiddleware',
      'embeddingNormalizationMiddleware',
      'embeddingRateLimitMiddleware',
      'embeddingTimeoutMiddleware',
      'embeddingTruncationMiddleware',
      'embeddingValidationMiddleware',
      'emptyResponseMiddleware',
      'errorTranslationMiddleware',
      'fallbackMiddleware',
      'generateFromStreamMiddleware',
      'imageBudgetMiddleware',
      'imageCacheMiddleware',
      'imageCoalescingMiddleware',
      'imageFallbackMiddleware',
      'imageRateLimitMiddleware',
      'imageTelemetryMiddleware',
      'imageTimeoutMiddleware',
      'instructionMiddleware',
      'jsonInstructionMiddleware',
      'overrideDecisionSettingsMiddleware',
      'overrideEmbeddingSettingsMiddleware',
      'overrideExtractionSettingsMiddleware',
      'overrideImageSettingsMiddleware',
      'overrideRerankingSettingsMiddleware',
      'overrideSettingsMiddleware',
      'overrideSpeechSettingsMiddleware',
      'overrideTranscriptionSettingsMiddleware',
      'rateLimitMiddleware',
      'rerankingBatchingMiddleware',
      'rerankingBudgetMiddleware',
      'rerankingCacheMiddleware',
      'rerankingInstructionMiddleware',
      'rerankingRateLimitMiddleware',
      'rerankingRequestSplitMiddleware',
      'rerankingTimeoutMiddleware',
      'rerankingTruncationMiddleware',
      'rerankingValidationMiddleware',
      'speechBudgetMiddleware',
      'speechCacheMiddleware',
      'speechCoalescingMiddleware',
      'speechFallbackMiddleware',
      'speechRateLimitMiddleware',
      'speechTimeoutMiddleware',
      'timeoutMiddleware',
      'transcriptionBudgetMiddleware',
      'transcriptionCacheMiddleware',
      'transcriptionCoalescingMiddleware',
      'transcriptionFallbackMiddleware',
      'transcriptionRateLimitMiddleware',
      'transcriptionTimeoutMiddleware',
      'unavailableDecisionModel',
      'unavailableEmbeddingModel',
      'unavailableImageModel',
      'unavailableLanguageModel',
      'unavailableRerankingModel',
      'unavailableSpeechModel',
      'unavailableTranscriptionModel',
      'wrapDecisionModel',
      'wrapExtractionModel',
      'wrapRerankingModel',
      'wrapSpeechModel',
      'wrapTranscriptionModel',
    ],
    middlewares: ['v4', 'v4', 'v4', 'v4', 'v4', 'v4', 'v4'],
    calls: ['ModelCallError', 'embedEach', 'modelCallError', 'rerankEach'],
    opentelemetry: ['imageOpenTelemetryMiddleware'],
    dependencies: [
      '@ai-sdk/gateway',
      '@ai-sdk/provider',
      '@ai-sdk/provider-utils',
      '@zukhruf/async',
      '@zukhruf/database',
      '@zukhruf/errors',
      '@zukhruf/single-flight',
      '@zukhruf/sql',
      'ai',
      'dataloader',
    ],
    peerDependencies: {
      '@opentelemetry/api': '^1.9.0',
    },
    peerDependenciesMeta: {
      '@opentelemetry/api': { optional: true },
    },
  });
});

void test.each(['development', 'production'], (mode) =>
  test(`with NODE_ENV=${mode}, where generateText replaces the error of a gateway with no key, modelCallError still gives not-configured`, async () => {
    // Act
    const result = await run(
      `
      import { createGateway } from '@ai-sdk/gateway';
      import { generateText } from 'ai';
      import { modelCallError } from '@zukhruf/model-middleware/calls';
      const gateway = createGateway({ apiKey: async () => '' });
      try {
        await generateText({ model: gateway('openai/gpt-5-mini'), prompt: 'hi' });
      } catch (error) {
        console.log(JSON.stringify([error.name, modelCallError(error)?.failure]));
      }
    `,
      { NODE_ENV: mode },
    );

    // Assert
    assert.deepEqual(result, [
      mode === 'production' ? 'GatewayError' : 'GatewayAuthenticationError',
      { kind: 'not-configured' },
    ]);
  }),
);

void test.each(
  [
    {
      name: 'the built root imports only node built-ins, @ai-sdk/provider for APICallError, @ai-sdk/provider-utils, @zukhruf/async, @zukhruf/errors for the message of a refused table name, @zukhruf/single-flight and its /memory, dataloader and its own files at run time',
      folder: [],
      found: 'node:crypto',
      allowed: (specifier: string) =>
        specifier.startsWith('node:') ||
        specifier === '@ai-sdk/provider' ||
        specifier === '@ai-sdk/provider-utils' ||
        specifier === '@zukhruf/async' ||
        specifier === '@zukhruf/errors' ||
        specifier === '@zukhruf/single-flight' ||
        specifier === '@zukhruf/single-flight/memory' ||
        specifier === 'dataloader',
    },
    {
      name: 'the built tables of the store import only @zukhruf/sql/postgres and @zukhruf/sql/sqlserver, which load no driver, and their own files at run time, so no host loads mssql, pg or postgres through the store',
      folder: ['store'],
      found: '@zukhruf/sql/sqlserver',
      allowed: (specifier: string) =>
        specifier === '@zukhruf/sql/postgres' ||
        specifier === '@zukhruf/sql/sqlserver',
    },
    {
      name: 'the built /calls subpath imports only node built-ins, ai, @ai-sdk/provider, @ai-sdk/gateway and @zukhruf/errors for the errors of a call, and its own files at run time',
      folder: ['calls'],
      found: 'ai',
      allowed: (specifier: string) =>
        specifier.startsWith('node:') ||
        specifier === 'ai' ||
        specifier === '@ai-sdk/provider' ||
        specifier === '@ai-sdk/gateway' ||
        specifier === '@zukhruf/errors',
    },
    {
      name: 'the built /opentelemetry subpath imports only @opentelemetry/api, @ai-sdk/provider for APICallError, the image metadata of the root and its own files at run time',
      folder: ['opentelemetry'],
      found: '@opentelemetry/api',
      allowed: (specifier: string) =>
        specifier === '@opentelemetry/api' ||
        specifier === '@ai-sdk/provider' ||
        specifier === '../image-telemetry.js',
    },
  ],
  ({ name, folder, found, allowed }) =>
    test(name, async () => {
      // Arrange
      const dist = join(import.meta.dirname, '..', 'dist', ...folder);
      const files = (await readdir(dist)).filter((file) =>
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
      assert.ok(specifiers.has(found), `the scan found no import of ${found}`);
      assert.deepEqual(
        [...specifiers].filter(
          (specifier) => !specifier.startsWith('./') && !allowed(specifier),
        ),
        [],
      );
    }),
);

test('a host that installs no mssql keeps a value in a store over a SQLite database, so the store never loads the SQL Server driver', async () => {
  // Act
  const result = await run(`
    import { registerHooks } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'mssql' || specifier.startsWith('mssql/'))
          throw Object.assign(new Error("Cannot find package 'mssql'"), { code: 'ERR_MODULE_NOT_FOUND' });
        return nextResolve(specifier, context);
      },
    });
    const { SqliteDatabase } = await import('@zukhruf/database/sqlite');
    const { ModelCacheStore } = await import('@zukhruf/model-middleware');
    const store = new ModelCacheStore(new SqliteDatabase(new DatabaseSync(':memory:')), { table: 'model_cache' });
    await store.set(new Map([['k', new Uint8Array([1, 2, 3])]]));
    const kept = await store.get(['k']);
    console.log(JSON.stringify([...kept.get('k')]));
  `);

  // Assert
  assert.deepEqual(result, [1, 2, 3]);
});
