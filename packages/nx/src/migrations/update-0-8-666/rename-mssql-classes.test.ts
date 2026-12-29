import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../testing/generator-tree.ts';
import renameMssqlClasses from './rename-mssql-classes.ts';

const prefix = 'rename-mssql-classes:';

test('an import whose new name the file has already keeps its old name as an alias, and so its uses, while SqlServerConnection moves, and a second run changes nothing', async () => {
  const before = `import { SqlServerDataSource, type SqlServerConnection } from '@zukhruf/sql/mssql';

export class MssqlDataSource {
  readonly source = new SqlServerDataSource({ server: 'localhost' });
  connection?: SqlServerConnection;
}
`;
  const after = `import { MssqlDataSource as SqlServerDataSource } from '@zukhruf/sql/mssql';
import type { SqlServerConnection } from '@zukhruf/sql/sqlserver';

export class MssqlDataSource {
  readonly source = new SqlServerDataSource({ server: 'localhost' });
  connection?: SqlServerConnection;
}
`;
  const info = [
    `1 imports MssqlDataSource as SqlServerDataSource from '@zukhruf/sql/mssql' in place of SqlServerDataSource, and its uses in the file keep that name`,
    `1 imports SqlServerConnection from '@zukhruf/sql/sqlserver', no longer from '@zukhruf/sql/mssql'`,
  ];
  const tree = generatorTree();
  const path = 'libs/store/src/store.ts';
  tree.write(path, before);

  const { nextSteps } = await renameMssqlClasses(tree);

  assert.equal(tree.read(path, 'utf8'), after);
  assert.deepEqual(
    nextSteps,
    info.map((line) => `${prefix} ${path}:${line}`),
  );

  const { nextSteps: again } = await renameMssqlClasses(tree);

  assert.equal(tree.read(path, 'utf8'), after);
  assert.deepEqual(again, []);
});
