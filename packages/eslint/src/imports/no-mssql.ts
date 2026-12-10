import { importBanRule } from '../authoring/import-ban.ts';

export default importBanRule({
  description:
    'Disallow mssql; @zukhruf/sql is the one SQL Server client over it',
  packages: ['mssql'],
  message:
    'Reach SQL Server through `SqlServerDataSource` of @zukhruf/sql/sqlserver. A client written over mssql again owns its own sessions, signals, timeouts and error classes.',
});
