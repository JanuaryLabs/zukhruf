import { importBanRule } from '../authoring/import-ban.ts';
import { outsideDependencies, outsidePackages } from '../authoring/owner.ts';
import { scopedRule } from '../authoring/scoped-rule.ts';

const outsideSql = outsidePackages(['@zukhruf/sql']);
const outsideSqlDependencies = outsideDependencies('@zukhruf/sql');

export default scopedRule(
  importBanRule({
    description:
      'Disallow mssql; @zukhruf/sql is the one SQL Server client over it',
    packages: ['mssql'],
    message:
      'Reach SQL Server through `SqlServerDataSource` of @zukhruf/sql/sqlserver. A client written over mssql again owns its own sessions, signals, timeouts and error classes.',
  }),
  (context) => outsideSql(context) && outsideSqlDependencies(context),
);
