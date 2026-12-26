# Schema drift

> **Design accepted 2026-12-01.** The words of the API (backlog #2625).

A package keeps objects in a database: tables, indexes, views and more. A later version of the package can declare them otherwise. The database still stores them as the earlier version made them. This context compares the objects of a database with their declaration, and makes the database store them as declared. The package declares, and `@zukhruf/database` applies the declaration at the first operation of the store that gives it (root ADR 0016).

## Language

### The declaration

**Schema drift**:
The difference between the objects that a database stores and their declaration. Atlas and Liquibase use the term. The name of the package comes from it.
_Avoid_: Schema (alone: in Postgres and SQL Server, a schema is a namespace of objects; in SQLite, it is one attached database), mismatch, diff

**Declaration**:
The CREATE statements of the objects that one package owns in a database, in the order to make them. A store gives it to `@zukhruf/database`, which applies or checks it (root ADR 0016); a host applies it itself only for data that it owns. Declarative schema management is the industry term for this way of work (Atlas).
_Avoid_: Schema (see above), migration, layout, version

**Name** (of a declaration):
The required `name` of a declaration, on every engine: `'<npm package>/<declaration>'`, such as `'@zukhruf/checkpoint/postgres'`. The package gives it, never the host, so it is the same on every host and deploy. It is the owner of the declaration's ledger rows. Helm's release name and kubectl's ApplySet id do the same work.
_Avoid_: Id, key, release (the host picks a Helm release name; the package picks this one)

**Element**:
One string of the `statements` of a declaration. It holds one statement, and the statement makes one declared object, or on Postgres describes one (an object comment). A closing semicolon and comments after the statement are permitted.
_Avoid_: Statement (the statement is the SQL that an element holds), entry, changeset (a Liquibase changeset is a change, not a shape)

**Object**:
A thing that a CREATE statement makes in a database and that the catalog lists. On SQLite: a table, a virtual table, an index, a view or a trigger. On Postgres and SQL Server: a table, an index, a view, a sequence, a function, a procedure, a DML trigger or a schema.
_Avoid_: Relation (a relation is a table or a view only), entity

**Kind**:
What an object is: `table`, `virtual table`, `trigger`, `index`, `view`, `sequence`, `function`, `procedure`, `schema`, `fulltext catalog` or `fulltext index`. The constructor reads it from the head of the statement on Postgres and SQL Server. An object comment has the kind `comment` in the ledger and in the drift report. The two full-text kinds are SQL Server's only.
_Avoid_: Type (a type is the type of a column), object type

**Declared object**:
The object that one statement of a declaration makes. `drift`, `check` and `apply` examine only declared objects.
_Avoid_: Main object, root

**Object comment**:
On Postgres: the description of a declared object, or of a column of a declared table or view, that an element `COMMENT ON <kind> <name> IS '<text>'` declares. It has a ledger row of its own, of kind `comment`, named by the kind and the qualified name of its target: `column app.runs.name`. Postgres keeps it in `pg_description`; SQL Server keeps the same fact as the extended property `MS_Description`.
_Avoid_: Comment alone where a comment of SQL (`--`, `/* */`) could be meant, description (the column of `pg_description`, and SQL Server's word)

**Owned object**:
On SQLite, an object that a statement adds to `sqlite_schema` after its declared object, for example the shadow tables of a virtual table or `sqlite_sequence`. SQLite makes and drops it with its declared object (sqlite-drift ADR 0004).
_Avoid_: Shadow object (a shadow table is one kind of owned object), internal object

**Head**:
The words of a statement before its body: `CREATE`, the optional `OR REPLACE`, `OR ALTER`, `UNIQUE`, `CLUSTERED` or `NONCLUSTERED`, the kind, and the name. For an index, the head ends with the table after `ON`.
_Avoid_: Prefix, signature (the signature of a function is its arguments)

**Qualified name**:
The name of an object with its schema, as `_warehouse.extraction_coverage`. An index takes the schema of its table. On SQL Server, the qualified name of an index also has its table: `dbo.runs.runs_by_name`; a full-text catalog has no schema (`docs_catalog`), and a full-text index is named by its table (`app.docs`). On SQLite, the name has no schema.
_Avoid_: Full name, path, identifier (an identifier is one part of a name)

### Drift

**Drift**:
How the database stores the objects of a declaration: `missing` when it stores none of them, `fits` when it stores each one as declared, and `stale` for all other cases. Of one object: `missing` or `stale`.
_Avoid_: Status, state, mismatch, outdated

**Missing**:
The drift of an object that the catalog does not list.
_Avoid_: Absent, not found

**Stale**:
The drift of an object that the catalog lists, but not as declared. On Postgres and SQL Server, also an object that has no ledger row.
_Avoid_: Outdated, dirty, changed

**Fits**:
The drift of a declaration whose objects the database stores as declared.
_Avoid_: Matches, up to date, clean

**Drift report**:
What `drift` gives: the drift of the declaration, each declared object that is missing or stale, with its name, kind and drift, and each leftover.
_Avoid_: Diff, plan (a plan is a list of changes; the report lists no change)

**Check**:
To find the drift and throw `SchemaDriftError` when it is not `fits`. A package checks when it opens, and runs no DDL.
_Avoid_: Validate (Flyway's word for a compare of checksums), verify, assert

### How the engines compare

**Dev database**:
On SQLite only: an empty database in memory where a declaration runs its statements once, to read the text that SQLite stores, or where the second try of `apply` compiles the writes of each table with foreign keys on, before it commits. The term comes from Atlas. Postgres and SQL Server have none.
_Avoid_: Shadow database (the Prisma term), blank database, scratch database

**Token**:
One word of SQL by the rules of the tokenizer of its engine: a keyword, a name, a quoted name, a number, a string or a symbol. A string, a quoted name, a dollar-quoted body (Postgres), a `[bracketed]` name and an `N'…'` string (SQL Server) are each one token. A comment and the spaces between tokens are not tokens.
_Avoid_: Lexeme, word

**Checksum**:
On Postgres and SQL Server: the SHA-256, in hex, of the tokens of one statement. Liquibase keeps an MD5 of each changeset (`MD5SUM`), and Flyway a checksum of each migration, for the same work.
_Avoid_: Hash (alone), fingerprint, digest

**Ledger**:
The table `zukhruf_schema_drift`. On Postgres and SQL Server, it has one row for each declared object and each object comment that `apply` made: its qualified name, its kind, the checksum of its statement, when it was applied, and its owner. On SQLite, it is in `main`, and has one row for each declared object: its name, its kind, its owner and when it was applied. It has no checksum, because SQLite compares the stored text. This term is ours: the nearest industry terms are Liquibase's change log table and Flyway's schema history table, which keep one row for each change, not one for each object.
_Avoid_: History table (it keeps no history), change log, migrations table

**Ledger row**:
The row of one object in the ledger.
_Avoid_: Record, entry

**Owner**:
The `name` of the declaration that a ledger row belongs to, in the column `owner`. One row, so one owner, for each object in a ledger. `apply` refuses an object that another owner holds, except a schema on Postgres and SQL Server, which holds the objects of several declarations and keeps the owner whose `apply` made it, and drops an object that its owner no longer names. On Postgres and SQL Server, a row that a version before the owner wrote has none until a declaration that names its object claims it. On SQLite, each row has an owner: the first `apply` claims each declared object that a version before the ledger made. A declaration that composes another's statements owns them.
_Avoid_: Creator, author, part-of (kubectl's label for the same fact)

**Removed object**:
An object whose ledger row the declaration's `name` owns and whose statement the declaration no longer has. `apply` drops it (a schema only loses its row); with `rows: 'keep'`, a removed table with rows makes `apply` throw `SchemaDriftError` with the drift `removed`. On SQLite, a trigger has a namespace of its own, so a table that becomes a view under its name is stale, not removed; with `rows: 'keep'`, `apply` still refuses it with the drift `removed` when it has rows, because a view keeps none.
_Avoid_: Orphan (an orphan has no owner), leftover (a leftover is a removed object that `drift` lists), stale (a stale object is still declared)

**Leftover**:
A removed object that the database still stores, as `drift` lists it in `leftovers`: `{ name, kind }`, by kind, then name. The next `apply` drops it. A leftover does not change the drift, `check` does not throw for it, and `SchemaDriftError` never carries one. Terraform's plan lists such a resource as "to destroy".
_Avoid_: Orphan, removed object (a removed object can also be one that the database no longer stores), extra

### Apply

**Apply**:
To make the database store each object of a declaration as declared, and to write the ledger rows. `@zukhruf/database` applies a store's declaration at the store's first operation (root ADR 0016); a host applies one itself only for data that it owns.
_Avoid_: Migrate (apply converts no values), sync, install, push

**Rows**:
The option of `apply` that tells it what to do with the rows of a stale table: `replace` or `keep`. The host gives it each time it applies. It has no default.
_Avoid_: Mode, strategy, policy

**Replace**:
To drop a stored object and make it from its statement. The rows of a replaced table are gone.
_Avoid_: Reset, recreate (a rebuild keeps the rows)

**Keep**:
The `rows` option that makes `apply` rebuild each stale table and not replace it.
_Avoid_: Migrate (keep converts no values), preserve

**Rebuild**:
To rename a stored table away, make the table from its statement, copy the columns that both tables have, and drop the old table. DacFx calls this a table rebuild.
_Avoid_: Replace (a replaced table loses its rows), transform, recreate, alter

**Dependent**:
An object that the database binds to a table and that a drop of the table must remove first: a view that reads the table, or a foreign key of another table that refers to it. `apply` reads each dependent from the catalog before a drop, and makes it again after.
_Avoid_: Child (a child table is one kind), reference

**Lock of the package**:
The lock that `apply` takes in its transaction, so two hosts do not apply at the same time: `pg_advisory_xact_lock` on Postgres, `sp_getapplock` with `@LockOwner = 'Transaction'` on SQL Server. The commit or the rollback releases it. On SQL Server, each statement of full-text DDL takes the same lock with `@LockOwner = 'Session'` and releases it at its own end, also when it fails, because the DDL cannot run in a transaction.

**Full-text catalog**, **Full-text index**:
On SQL Server: a catalog is a name in the database, with no schema, that groups full-text indexes. A full-text index is the word index of one table, at most one for each table, with no name of its own; the report and the ledger name it by its table, `app.docs`. Its key index is the unique index after `KEY INDEX`. SQL Server fills the index in the background after `CREATE` (population), so a search can miss rows for a while after `apply`. Postgres's `tsvector` with a GIN index and SQLite's FTS5 virtual table do the same work.
_Avoid_: Mutex, lease (a lease ends by time)

**Queryable**:
The port through which the Postgres and SQL Server declarations send their SQL: `PostgresQueryable` and `SqlServerQueryable` of `@zukhruf/sql`. It has `query` and `transaction`; `drift` and `check` take only `query`.
_Avoid_: Session, connection, client, pool, driver
