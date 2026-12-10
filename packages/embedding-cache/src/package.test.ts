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

test('a consumer imports each subpath by its package name, and the package has no runtime dependency on ai', async () => {
  // Act
  const result = await run(`
    const { embeddingCacheMiddleware, MemoryEmbeddingCacheStore } = await import('@zukhruf/embedding-cache');
    const { SqliteEmbeddingCacheStore } = await import('@zukhruf/embedding-cache/sqlite');
    const { SqlServerEmbeddingCacheStore } = await import('@zukhruf/embedding-cache/sqlserver');
    const { default: manifest } = await import('@zukhruf/embedding-cache/package.json', { with: { type: 'json' } });
    console.log(JSON.stringify({
      middleware: embeddingCacheMiddleware({ store: new MemoryEmbeddingCacheStore() }).specificationVersion,
      sqlite: typeof SqliteEmbeddingCacheStore,
      sqlserver: typeof SqlServerEmbeddingCacheStore,
      dependencies: Object.keys(manifest.dependencies ?? {}),
    }));
  `);

  // Assert
  assert.deepEqual(result, {
    middleware: 'v4',
    sqlite: 'function',
    sqlserver: 'function',
    dependencies: ['@ai-sdk/provider', '@zukhruf/schema-drift', '@zukhruf/sql'],
  });
});

test('the built package imports only node built-ins, the paths of @zukhruf/schema-drift and @zukhruf/sql and its own files at run time', async () => {
  // Arrange
  const dist = join(import.meta.dirname, '..', 'dist');
  const files = (await readdir(dist)).filter((file) => file.endsWith('.js'));

  // Act
  const specifiers = new Set<string>();
  for (const file of files) {
    const source = await readFile(join(dist, file), 'utf8');
    for (const match of source.matchAll(
      /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g,
    ))
      specifiers.add(match[1] ?? '');
  }

  // Assert
  assert.ok(specifiers.has('node:crypto'), 'the scan found no imports');
  assert.deepEqual(
    [...specifiers].filter(
      (specifier) =>
        !specifier.startsWith('node:') &&
        !specifier.startsWith('./') &&
        !specifier.startsWith('@zukhruf/schema-drift/') &&
        !specifier.startsWith('@zukhruf/sql/'),
    ),
    [],
  );
});
