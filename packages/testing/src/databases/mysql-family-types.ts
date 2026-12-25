// The types of the package that the declarations of the mysql and the mariadb
// area use: each area exports them, so a test that imports one area can name
// them.
export type { DockerTestbedOptions } from '../docker/testbed.ts';
export type { DatabaseCollector, DatabaseServerKind } from './collector.ts';
export type { Database, DatabaseOptions } from './database.ts';
export type { MysqlFamilyCollector } from './mysql-family-collector.ts';
export type {
  MysqlFamilyDatabase,
  MysqlFamilyServer,
  PoolAccount,
  PoolServer,
} from './mysql-family-server.ts';
export type { OwnedPool } from './owned-pools.ts';
