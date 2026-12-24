import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

function isCheckpoint(module: unknown): module is typeof import('./index.ts') {
  return (
    typeof module === 'object' &&
    module !== null &&
    'ConsumerGroup' in module &&
    typeof module.ConsumerGroup === 'function' &&
    'CheckpointStore' in module &&
    typeof module.CheckpointStore === 'function'
  );
}

void test.each(
  [
    {
      build: 'the built module',
      entry: new URL('../dist/index.js', import.meta.url).href,
    },
    {
      build: 'the source',
      entry: new URL('index.ts', import.meta.url).href,
    },
  ],
  ({ build, entry }) =>
    test(`${build} of @zukhruf/checkpoint loads no mssql, so a host of SQLite claims and commits without it (#9096)`, async () => {
      // Arrange: a host that installs no mssql, as Node refuses a package
      // that is not there.
      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === 'mssql' || specifier.startsWith('mssql/'))
            throw Object.assign(new Error("Cannot find package 'mssql'"), {
              code: 'ERR_MODULE_NOT_FOUND',
            });
          return nextResolve(specifier, context);
        },
      });
      try {
        using connection = open(':memory:');
        const checkpoint: unknown = await import(entry);
        assert.ok(isCheckpoint(checkpoint));
        const group = new checkpoint.ConsumerGroup(
          'copy',
          new checkpoint.CheckpointStore(new SqliteDatabase(connection)),
        );

        // Act
        const context = await group.claim(
          { stream: 'messages', partition: 'inbox' },
          {
            version: 1,
            encode: (position: number) => position,
            decode: (_version, json) => Number(json),
          },
        );
        await context.commit(1);
        const again = await group.claim(
          { stream: 'messages', partition: 'inbox' },
          {
            version: 1,
            encode: (position: number) => position,
            decode: (_version, json) => Number(json),
          },
        );

        // Assert
        assert.equal(again.checkpoint?.position, 1);
      } finally {
        hooks.deregister();
      }
    }),
);
