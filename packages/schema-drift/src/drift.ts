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
  | 'schema';

/** One declared object that does not fit. */
export type DriftedObject = {
  /** Qualified on Postgres and SQL Server: '_warehouse.extraction_coverage'. An index on SQL Server: 'dbo.runs.runs_by_name'. */
  readonly name: string;
  readonly kind: ObjectKind;
  readonly drift: 'missing' | 'stale';
};

export type DriftReport = {
  readonly drift: Drift;
  /** Each missing or stale object, in the order of the declaration. Empty when drift is 'fits'. */
  readonly objects: readonly DriftedObject[];
};
