import { importBanRule } from '../authoring/import-ban.ts';
import { outsidePackages } from '../authoring/owner.ts';
import { scopedRule } from '../authoring/scoped-rule.ts';

export default scopedRule(
  importBanRule({
    description:
      'Disallow tedious; @zukhruf/sql is the one SQL Server client over mssql',
    packages: ['tedious'],
    message:
      'Reach SQL Server through `SqlServerDataSource` of @zukhruf/sql/sqlserver. A client written over tedious again owns its own sessions, signals, timeouts and error classes.',
  }),
  outsidePackages(['@zukhruf/sql']),
);
