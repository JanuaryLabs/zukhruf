import type mssql from 'mssql';

/**
 * The mssql module. No module of `./sqlserver` imports it when it loads: a
 * data source loads it at its first call and hands it to the code that needs
 * its classes and constants (ADR 0018).
 */
export type MssqlModule = typeof mssql;
