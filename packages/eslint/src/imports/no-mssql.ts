import { importBanRule } from '../authoring/import-ban.ts';
import { outsideDependencies, outsidePackages } from '../authoring/owner.ts';
import { scopedRule } from '../authoring/scoped-rule.ts';

// @testrig/sqlserver makes the databases of tests, also of those of
// @zukhruf/sql, so it cannot reach SQL Server through that package.
const outsideOwners = outsidePackages(['@zukhruf/sql', '@testrig/sqlserver']);
const outsideSqlDependencies = outsideDependencies('@zukhruf/sql');

export default scopedRule(
  importBanRule({
    description:
      'Disallow mssql; @zukhruf/sql is the one SQL Server client over it',
    packages: ['mssql'],
    message:
      'Reach SQL Server through `MssqlDataSource` of @zukhruf/sql/mssql. A client written over mssql again owns its own sessions, signals, timeouts and error classes.',
  }),
  (context) => outsideOwners(context) && outsideSqlDependencies(context),
);
