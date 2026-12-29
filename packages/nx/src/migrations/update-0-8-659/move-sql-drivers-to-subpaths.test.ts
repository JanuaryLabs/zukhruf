import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../testing/generator-tree.ts';
import moveSqlDriversToSubpaths from './move-sql-drivers-to-subpaths.ts';

const prefix = 'move-sql-drivers-to-subpaths:';

test('a value import of SqlServerDataSource moves to @zukhruf/sql/mssql whole, and a second run changes nothing', async () => {
  const before = `import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';

export const source = new SqlServerDataSource({ server: 'localhost' });
`;
  const after = `import { SqlServerDataSource } from '@zukhruf/sql/mssql';

export const source = new SqlServerDataSource({ server: 'localhost' });
`;
  const info = [
    `1 imports SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
  ];
  const tree = generatorTree();
  const path = 'libs/store/src/store.ts';
  tree.write(path, before);

  const { nextSteps } = await moveSqlDriversToSubpaths(tree);

  assert.equal(tree.read(path, 'utf8'), after);
  assert.deepEqual(
    nextSteps,
    info.map((line) => `${prefix} ${path}:${line}`),
  );

  const { nextSteps: again } = await moveSqlDriversToSubpaths(tree);

  assert.equal(tree.read(path, 'utf8'), after);
  assert.deepEqual(again, []);
});
