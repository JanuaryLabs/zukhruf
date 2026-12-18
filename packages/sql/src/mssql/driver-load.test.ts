import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

import { test } from '@zukhruf/parameterized-test';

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
        const sqlserver: typeof import('../sqlserver/index.ts') = await import(
          port
        );
        const mssql: typeof import('./index.ts') = await import(driver);
        const quoted = sqlserver.quoteIdentifier('a]b');
        const unused = new mssql.SqlServerDataSource({
          server: 'localhost',
        });
        await unused[Symbol.asyncDispose]();
        await using source = new mssql.SqlServerDataSource({
          server: 'localhost',
        });
        const query = await source.query('SELECT 1', {}).then(
          () => 'resolved',
          (error: unknown) => Object(error).code,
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
