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
  | 'comment';

/** One declared object that does not fit. */
export type DriftedObject = {
  /** Qualified on Postgres and SQL Server: '_warehouse.extraction_coverage'. An index on SQL Server: 'dbo.runs.runs_by_name'. A trigger on Postgres: 'app.runs.runs_audited'; on SQL Server: 'dbo.runs_audited'. A comment on Postgres: the kind of its target and its name, 'column _warehouse.extraction_coverage.stream'. */
  readonly name: string;
  readonly kind: ObjectKind;
  readonly drift: 'missing' | 'stale';
};

/** A table that apply would drop, since the declaration no longer names it, and that has rows (ADR 0016). */
export type RemovedTable = {
  /** Qualified, as the ledger names it: '_warehouse.archive'. */
  readonly name: string;
  readonly kind: 'table';
  readonly drift: 'removed';
  readonly rows: number;
};

export type DriftReport = {
  readonly drift: Drift;
  /** Each missing or stale object, in the order of the declaration. Empty when drift is 'fits'. */
  readonly objects: readonly DriftedObject[];
};
