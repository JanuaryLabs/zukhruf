# Hosts move with a migration of `@zukhruf/nx` that rewrites each call it can prove, and logs the rest

Status: Accepted 2026-12-18 (backlog #9372).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"), with one migration for this package and `@zukhruf/sqlite-queue`. He ruled that a deterministic break ships a codemod in the same release (2026-12-17); the scope is the session's, as checkpoint ADR 0022 and mutex ADR 0052. The paper is [docs/paper/README.md](../paper/README.md).

## Decision

1. `move-sqlite-queue-and-notify-to-database`, the one migration of `@zukhruf/nx` for this package and `@zukhruf/sqlite-queue` (sqlite-queue ADR 0015 maps the queue's half), on `rewriteTypeScript` of `packages/nx/src/migrations/typescript-rewrite`, reads each file that imports `@zukhruf/sqlite-notify` or its `./thread`.
2. It removes `Notifications.install(…);`, rewrites `new Notifications({ database: E, … })` to `new Notifications(new SqliteDatabase(E), { … })`, the `path` form to a `SqliteDatabase` over `open(P, { journal: new WriteAheadLog({ synchronous: 'full' }) })`, and `await NotificationsThread.create(O)` to `new NotificationsThread(O)`.
3. It logs, and leaves: the close that a rewritten `path` form now needs; a `create` in a `try`; the removed option types; a non-literal options object; a file that wraps one connection in two `SqliteDatabase`s.
4. It adds `@zukhruf/database` (and `@zukhruf/sqlite-open` when it adds `open`) at the host's range, and runs `formatFiles` once.

## Consequences

- No repo outside zukhruf imports this package today (searched 2026-12-18); the migration rewrites the pool and the queue test, and serves hosts that upgrade later.
- The files of 0.8.x on disk are not code: the log and the release notes name the one-time `DROP TABLE zukhruf_notify_version` ([ADR 0017](./0017-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md)).
