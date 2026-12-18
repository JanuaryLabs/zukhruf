import assert from 'node:assert/strict';
import { mkdir, readdir, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

const modules = join(import.meta.dirname, '..', '..', '..', 'node_modules');
const tsc = join(
  dirname(
    createRequire(import.meta.url).resolve('@typescript/native/package.json'),
  ),
  'bin',
  'tsc',
);

/**
 * A host that installs none of the withheld packages: its node_modules links
 * every other package of the workspace's node_modules, and its tsconfig checks
 * the declarations it imports (skipLibCheck false). preserveSymlinks keeps
 * each file at its path in the host, so a lookup from @zukhruf/sql's
 * declarations walks up the host, as in an installed copy. The test target
 * builds dist first, so the host reads the declarations that npm ships.
 */
async function host(
  withheld: readonly string[],
  code: string,
): Promise<AsyncDisposable & { readonly path: string }> {
  const folder = await new TemporaryFiles().directory('sql-declarations-', {
    files: {
      'package.json': '{ "type": "module" }\n',
      'host.ts': code,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ESNext',
          module: 'NodeNext',
          lib: ['ESNext'],
          types: ['node'],
          strict: true,
          skipLibCheck: false,
          preserveSymlinks: true,
          noEmit: true,
        },
        files: ['host.ts'],
      }),
    },
  });
  await mkdir(join(folder.path, 'node_modules', '@types'), { recursive: true });
  for (const name of await readdir(modules)) {
    if (name === '@types' || name === '.bin' || withheld.includes(name))
      continue;
    await symlink(join(modules, name), join(folder.path, 'node_modules', name));
  }
  for (const name of await readdir(join(modules, '@types'))) {
    if (withheld.includes(`@types/${name}`)) continue;
    await symlink(
      join(modules, '@types', name),
      join(folder.path, 'node_modules', '@types', name),
    );
  }
  return folder;
}

const SQL_SERVER = ['mssql', 'tedious', '@types/mssql'];
const PG = ['pg', '@types/pg'];
const POSTGRES_JS = ['postgres'];

void test.each(
  [
    {
      entry: 'sqlserver',
      withheld: [...SQL_SERVER, ...PG, ...POSTGRES_JS],
      ports: [
        'SqlServerQueryable',
        'SqlServerDataSource',
        'SqlServerConnection',
        'SqlServerTransaction',
      ],
    },
    {
      entry: 'postgres',
      withheld: [...SQL_SERVER, ...PG, ...POSTGRES_JS],
      ports: ['PostgresQueryable', 'PostgresDataSource', 'PostgresConnection'],
    },
    { entry: 'mssql', withheld: [...PG, ...POSTGRES_JS], ports: [] },
    { entry: 'pg', withheld: [...SQL_SERVER, ...POSTGRES_JS], ports: [] },
    { entry: 'postgres-js', withheld: [...SQL_SERVER, ...PG], ports: [] },
  ],
  ({ entry, withheld, ports }) =>
    test(`the declarations of ./${entry} type-check without skipLibCheck in a host that installs none of ${withheld.join(', ')}${ports.length === 0 ? '' : `, and it exports ${ports.join(', ')}`} (#9214, #9192)`, async () => {
      // Arrange: every export of the entry, so each declaration it reaches
      // loads, and each port by its name.
      await using project = await host(
        withheld,
        `import * as entry from '@zukhruf/sql/${entry}';\nexport type Entry = typeof entry;\nexport type Ports = [${ports.map((port) => `entry.${port}`).join(', ')}];\n`,
      );

      // Act
      const { exitCode, stdout } = await new Command(
        process.execPath,
        [tsc, '--project', project.path, '--pretty', 'false'],
        { env: process.env, clock: globalThis, cwd: project.path },
      ).run();

      // Assert
      assert.deepEqual({ exitCode, stdout }, { exitCode: 0, stdout: '' });
    }),
);
