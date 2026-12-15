import { importBanRule } from '../authoring/import-ban.ts';
import { outsideDependencies, outsidePackages } from '../authoring/owner.ts';
import { scopedRule } from '../authoring/scoped-rule.ts';

const outsideSql = outsidePackages(['@zukhruf/sql']);
const outsideSqlDependencies = outsideDependencies('@zukhruf/sql');

export default scopedRule(
  importBanRule({
    description:
      'Disallow tedious; @zukhruf/sql is the one SQL Server client over mssql',
    packages: ['tedious'],
    message:
      'Reach SQL Server through `SqlServerDataSource` of @zukhruf/sql/sqlserver. A client written over tedious again owns its own sessions, signals, timeouts and error classes.',
  }),
  (context) => outsideSql(context) && outsideSqlDependencies(context),
);
