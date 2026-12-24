import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

import { test } from '@zukhruf/parameterized-test';

function isSqlserver(
  module: unknown,
): module is typeof import('../sqlserver/index.ts') {
  return (
    typeof module === 'object' &&
    module !== null &&
    'quoteIdentifier' in module &&
    typeof module.quoteIdentifier === 'function'
  );
}

function isMssql(module: unknown): module is typeof import('./index.ts') {
  return (
    typeof module === 'object' &&
    module !== null &&
    'MssqlDataSource' in module &&
    typeof module.MssqlDataSource === 'function'
  );
}

void test.each(
  [
    {
      build: 'the built modules',
      port: new URL('../../dist/sqlserver/index.js', import.meta.url).href,
      driver: new URL('../../dist/mssql/index.js', import.meta.url).href,
    },
    {
      build: 'the source',
      port: new URL('../sqlserver/index.ts', import.meta.url).href,
      driver: new URL('index.ts', import.meta.url).href,
    },
  ],
  ({ build, port, driver }) =>
    test(`${build} of ./sqlserver and ./mssql load no mssql at import, nor when a data source is built or disposed unused; the first query loads it`, async () => {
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
        // Act
        const sqlserver: unknown = await import(port);
        assert.ok(isSqlserver(sqlserver));
        const mssql: unknown = await import(driver);
        assert.ok(isMssql(mssql));
        const quoted = sqlserver.quoteIdentifier('a]b');
        const unused = new mssql.MssqlDataSource({
          server: 'localhost',
        });
        await unused[Symbol.asyncDispose]();
        await using source = new mssql.MssqlDataSource({
          server: 'localhost',
        });
        const query = await source.query('SELECT 1', {}).then(
          () => 'resolved',
          (error: unknown): unknown => Reflect.get(Object(error), 'code'),
        );

        // Assert
        assert.deepEqual(
          { quoted, query },
          { quoted: '[a]]b]', query: 'ERR_MODULE_NOT_FOUND' },
        );
      } finally {
        hooks.deregister();
      }
    }),
);
