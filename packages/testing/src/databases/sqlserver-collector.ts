import { type DatabaseCollector, inServer } from './collector.ts';

export interface SqlServerServer {
  host: string;
  port: number;
  password: string;
}

export const connectionString = (
  { host, port, password }: SqlServerServer,
  database: string,
): string =>
  `Server=${host},${port};Database=${database};User Id=sa;Password=${password};TrustServerCertificate=true;Encrypt=false;`;

/** Runs `sqlcmd` of the `mssql/server` image in the server's container. */
export const sqlserver: DatabaseCollector = {
  kind: 'sqlserver',
  execute: inServer(
    'exec /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P "$MSSQL_SA_PASSWORD" -b -h -1 -W -Q "SET NOCOUNT ON; $1"',
  ),
  drop: (name) =>
    `IF DB_ID('${name}') IS NOT NULL BEGIN ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${name}]; END`,
};

/**
 * The statements that drop the login `user` and its user in `database`. It
 * disables the login first, so no new session of it starts, kills each of
 * its sessions once and waits until the server removed them, since DROP
 * LOGIN fails with 15434 while a session of the login lives. A session that
 * ended before its KILL fails the KILL with 6106. A database that was
 * dropped first took the user with it. SQL Server refuses to drop a user that
 * owns something (15138, 15183, 15421), gave a grant (15284) or is what a
 * procedure runs as (15136), as the user of an app in db_owner does: that user
 * stays until the drop of the database. A login that is gone needs no drop,
 * so a second disposal does nothing (ADR 0054). The disposal of a login and
 * its undo step both run it.
 */
export const dropLogin = (user: string, database: string): string =>
  `IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'${user}') RETURN;
ALTER LOGIN [${user}] DISABLE;
DECLARE @killed TABLE (session_id int PRIMARY KEY);
DECLARE @session int, @kill nvarchar(30);
WHILE 1 = 1
BEGIN
  SET @session = NULL;
  SELECT TOP (1) @session = session_id FROM sys.dm_exec_sessions
  WHERE login_name = N'${user}' AND session_id NOT IN (SELECT session_id FROM @killed);
  IF @session IS NOT NULL
  BEGIN
    INSERT INTO @killed VALUES (@session);
    SET @kill = N'KILL ' + CAST(@session AS nvarchar(10));
    BEGIN TRY EXEC (@kill); END TRY
    BEGIN CATCH IF ERROR_NUMBER() <> 6106 THROW; END CATCH;
  END
  ELSE IF EXISTS (SELECT 1 FROM sys.dm_exec_sessions WHERE login_name = N'${user}')
    WAITFOR DELAY '00:00:00.010';
  ELSE BREAK;
END;
BEGIN TRY
  IF DB_ID(N'${database}') IS NOT NULL EXEC (N'USE [${database}]; DROP USER IF EXISTS [${user}];');
END TRY
BEGIN CATCH IF ERROR_NUMBER() NOT IN (15136, 15138, 15183, 15284, 15421) THROW; END CATCH;
DROP LOGIN [${user}];`;
