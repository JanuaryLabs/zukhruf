/** How a database stores the objects of a declaration: none of them, each one as declared, or anything else. */
export type Drift = 'missing' | 'stale' | 'fits';

/** What apply does with the rows of a stale table. It has no default. */
export type Rows = 'replace' | 'keep';

export type ObjectKind =
  | 'table'
  | 'virtual table'
  | 'trigger'
  | 'index'
  | 'view'
  | 'sequence'
  | 'function'
  | 'procedure'
  | 'schema'
  | 'comment'
  | 'fulltext catalog'
  | 'fulltext index';

/** One declared object that does not fit. */
export type DriftedObject = {
  /** Qualified on Postgres and SQL Server: '_warehouse.extraction_coverage'. An index on SQL Server: 'dbo.runs.runs_by_name'. A trigger on Postgres: 'app.runs.runs_audited'; on SQL Server: 'dbo.runs_audited'. A full-text index on SQL Server: its table, 'dbo.docs'; a full-text catalog: its name, 'docs_catalog'. A comment on Postgres: the kind of its target and its name, 'column _warehouse.extraction_coverage.stream'. */
  readonly name: string;
  readonly kind: ObjectKind;
  readonly drift: 'missing' | 'stale';
};

/** A table that apply would drop, since the declaration no longer names it as a table, and that has rows (ADR 0016). */
export type RemovedTable = {
  /** Qualified, as the ledger names it: '_warehouse.archive'. */
  readonly name: string;
  readonly kind: 'table';
  readonly drift: 'removed';
  readonly rows: number;
};

/** An object that the name of the declaration owns in the ledger and that the declaration no longer names. The next apply drops it, or refuses a table with rows under rows 'keep' (ADR 0002). */
export type Leftover = {
  /** As the ledger names it: qualified on Postgres and SQL Server. */
  readonly name: string;
  readonly kind: ObjectKind;
};

export type DriftReport = {
  /** The drift of the declared objects only: a leftover never changes it. */
  readonly drift: Drift;
  /** Each missing or stale object, in the order of the declaration. Empty when drift is 'fits'. */
  readonly objects: readonly DriftedObject[];
  /** Each object that the ledger says the name owns, that the declaration no longer names and that the database still stores, by kind, then name. */
  readonly leftovers: readonly Leftover[];
};
