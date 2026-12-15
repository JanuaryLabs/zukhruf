import { describe, test } from '@zukhruf/parameterized-test';

import noPromiseField from '../async-values/no-promise-field.ts';
import noMssql from '../imports/no-mssql.ts';
import noRawDatabaseSync from '../imports/no-raw-database-sync.ts';
import noRawTempDirectory from '../imports/no-raw-temp-directory.ts';
import noTedious from '../imports/no-tedious.ts';
import island from '../island/plugin.ts';
import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typedRuleTester } from '../testing/rule-tester.ts';

const ddl = `export const make = 'CREATE TABLE jobs (id INTEGER PRIMARY KEY)';`;

// Each test starts a workspace of its own, so the tests run at the same time.
describe('a rule is silent in what owns the remedy it sends code to', () => {
  void test.each(
    [
      {
        label: 'no-mssql in each file of @zukhruf/sql',
        rule: noMssql,
        owner: '@zukhruf/sql',
        code: `import sql from 'mssql';\nexport { sql };`,
        owned: 'src/data-source.ts',
        reported: ['packages/other/src/data-source.ts'],
      },
      {
        label: 'no-tedious in each file of @zukhruf/sql',
        rule: noTedious,
        owner: '@zukhruf/sql',
        code: `import { Connection } from 'tedious';\nexport { Connection };`,
        owned: 'src/data-source.ts',
        reported: ['packages/other/src/data-source.ts'],
      },
      {
        label: 'no-raw-database-sync in each file of @zukhruf/sqlite-open',
        rule: noRawDatabaseSync,
        owner: '@zukhruf/sqlite-open',
        code: `import { DatabaseSync } from 'node:sqlite';\nexport const database = new DatabaseSync(':memory:');`,
        owned: 'src/open.ts',
        reported: ['packages/other/src/open.ts'],
      },
      {
        label: 'no-raw-temp-directory in TemporaryFiles of @zukhruf/fs only',
        rule: noRawTempDirectory,
        owner: '@zukhruf/fs',
        code: `import { mkdtemp } from 'node:fs/promises';\nexport const make = () => mkdtemp('/tmp/x-');`,
        owned: 'src/temporary-files.ts',
        reported: [
          'packages/owner/src/atomic-write.ts',
          'packages/other/src/temporary-files.ts',
        ],
      },
      {
        label: 'no-promise-field in the Latch of @zukhruf/async only',
        rule: noPromiseField,
        owner: '@zukhruf/async',
        code: `export class Gate {\n  readonly opened: Promise<void> = Promise.resolve();\n}`,
        owned: 'src/latch.ts',
        reported: ['packages/owner/src/once.ts', 'packages/other/src/latch.ts'],
      },
      {
        label: 'island/no-runtime-ddl in each file of @zukhruf/schema-drift',
        rule: island.rules['no-runtime-ddl'],
        owner: '@zukhruf/schema-drift',
        code: ddl,
        owned: 'src/declaration.ts',
        reported: ['packages/other/src/declaration.ts'],
      },
      {
        label: 'island/no-runtime-ddl in each file of @zukhruf/testing',
        rule: island.rules['no-runtime-ddl'],
        owner: '@zukhruf/testing',
        code: ddl,
        owned: 'src/databases/template.ts',
        reported: ['packages/other/src/databases/template.ts'],
      },
    ],
    ({ label, rule, owner, code, owned, reported }) =>
      test(`${label}, and reports the same code elsewhere`, async () => {
        // Arrange: two islands, the owner and another package, with the same
        // code in each file on disk, so the tsconfig holds every file for the
        // typed rules.
        const ownedFile = `packages/owner/${owned}`;
        await using workspace = await fixtureWorkspace({
          'nx.json': '{}',
          'tsconfig.json': JSON.stringify({
            compilerOptions: {
              strict: true,
              noEmit: true,
              target: 'esnext',
              module: 'nodenext',
              lib: ['esnext'],
              types: [],
            },
            include: ['packages/**/*.ts'],
          }),
          'packages/owner/package.json': JSON.stringify({ name: owner }),
          'packages/owner/project.json': JSON.stringify({
            tags: ['layer:island'],
          }),
          'packages/other/package.json': JSON.stringify({
            name: '@acme/other',
          }),
          'packages/other/project.json': JSON.stringify({
            tags: ['layer:island'],
          }),
          ...Object.fromEntries(
            [ownedFile, ...reported].map((file) => [file, `${code}\n`]),
          ),
        });

        // Act and Assert
        typedRuleTester(workspace.root).run(label, rule, {
          valid: [{ code, filename: workspace.path(ownedFile) }],
          invalid: reported.map((file) => ({
            code,
            filename: workspace.path(file),
            errors: 1,
          })),
        });
      }),
  );
});
