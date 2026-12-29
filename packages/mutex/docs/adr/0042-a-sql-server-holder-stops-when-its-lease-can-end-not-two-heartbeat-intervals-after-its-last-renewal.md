# A SQL Server holder stops when its lease can end, not two heartbeat intervals after its last renewal

Tests changed on 2026-12-29 (#11961): the test of a heartbeat that wakes after its lease ended is deleted, and the lease-loss test has the rows `DockerEngineStore`, `PostgresStore` and `SqlServerStore`; `PostgresStore` shares its heartbeat with `MysqlStore` and `MariadbStore`.

Superseded in part on 2026-12-03 (#7017) for a renewal that fails with an error. The holder tries such a renewal again each second, or each `heartbeatInterval` when that is shorter, and loses its lease only at this ADR's deadline ([ADR 0044](./0044-a-sql-server-holder-tries-a-failed-renewal-again-until-its-lease-can-end.md)).

Status: Accepted 2026-12-02 (backlog #5973).

Decision-makers: the zukhruf session of #5973 (a subagent of the #6308 sweep) decided from the measurements and the leaders below. No split was left to the owner.

`SqlServerStore` keeps a lease row for each key, and the server ends the lease `leaseDuration` after the last renewal, on its own clock ([ADR 0035](./0035-a-sql-server-key-is-a-lease-that-ends-unless-its-holder-renews-it.md)). Until now the holder stopped on a different rule: when no renewal succeeded within two `heartbeatInterval`s of the send of its last renewal that succeeded. A renewal starts one interval after that send, so each renewal had one interval to answer, whatever the lease. The constructor required `leaseDuration > 2 * heartbeatInterval`, as client-go requires `LeaseDuration > RenewDeadline`, so the holder stopped before the lease could end.

Over a slow link the one interval was too short. On the devbox engine over Tailscale (ping avg 418 ms, max 652 ms; Mac load 25-45), `nx run mutex:test -- --test-name-pattern=SqlServerStore` failed 19 of 83 tests, 10 of them with `LeaseLostError` whose cause was the `TimeoutError` of a renewal. A preload that timed each statement of tedious measured the renewal statement at p50 512 ms, p90 797 ms, max 953 ms: the median renewal took longer than the 500 ms that the contract subject (`heartbeatInterval: 500`, `leaseDuration: 2_000`) gave it, while the lease on the server still had 1.5 s left. The holder gave up a key that no other store could take yet.

The two intervals came from client-go, whose waiters watch the lease on their own clocks: a candidate takes over when it saw the same record for `LeaseDuration` (`leaderelection.go`, `isLeaseValid`), so a leader must stop by an earlier `RenewDeadline` to leave room for the skew between clocks. `SqlServerStore` does not have that problem: ADR 0035 chose the server's clock, as etcd does, and a grant compares the last renewal with `SYSUTCDATETIME()` in the same statement. The leaders that count the lease on the server let the holder keep working until the lease's own time:

| Leader                             | When a renewal is sent                             | How long the holder keeps going without a renewal                                                                     | Source                                           |
| ---------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| etcd `clientv3` lease              | `TTL / 3` after the last answer                    | `TTL` after the last answer: the keep-alive channel closes when `ka.deadline` passes                                  | `client/v3/lease.go`:549-550, 582                |
| Consul `api.Session.RenewPeriodic` | `TTL / 2`, then each second after a failed renewal | `TTL` after the last renewal that succeeded                                                                           | `api/session.go`:178, 182, 189                   |
| ZooKeeper client                   | when the connection was idle for `readTimeout / 2` | `readTimeout = 2/3` of the session timeout of no answer, then it reconnects within the session                        | `ClientCnxn.java`:1224, 1253, 1420               |
| client-go `leaderelection`         | each `RetryPeriod` (2 s)                           | `RenewDeadline` (10 s), its own option, smaller than `LeaseDuration` (15 s) because waiters count on their own clocks | `tools/leaderelection/leaderelection.go`:83, 388 |

In none of them does a renewal get only one renewal period to answer: the limit is the time that is left until the holder's deadline, and the deadline comes from the lease.

## Decision

A `SqlServerStore` holder stops when no renewal succeeded within `leaseDuration` of the moment the statement of its last renewal that succeeded went to the server (for the first renewal, the grant's statement). Each renewal may take until then. The server writes `renewed` when it runs the statement, which is later than the send, so the holder still stops before the server can end the lease, as long as the two clocks run at the same rate. This is etcd's deadline, counted from the send instead of from the answer, which is the safer side.

- `heartbeatInterval` is the time between two renewals and between two tries of a waiter, and nothing else.
- `leaseDuration` stays larger than two heartbeat intervals. The reason is now that a renewal has more than one interval to answer: the first renewal starts one interval after the grant.
- A heartbeat that wakes when the lease already ended (an event loop that woke late) sends no renewal and loses the lease. Before, it gave `timeout()` a negative time (Node printed `TimeoutNegativeWarning`) and still sent the renewal, which could renew a lease that its holder had given up.
- A renewal that fails with an error still loses the lease at once. Consul retries a failed renewal each second until the TTL passes; that is not part of this decision.
- The other stores do not change. The session stores (`PostgresStore`, `MysqlStore`, `MariadbStore`) and `DockerEngineStore` have no lease on the server: their lock lives as long as their session or claim. Their heartbeat follows the ZooKeeper client: a look one interval after the last answer, and a loss when no answer came two intervals after it.

## Considered Options

- **Keep two intervals and give the test subjects a longer interval.** The subject's 500 ms is what a waiter of the contract tests waits between two tries, so a longer interval makes every wait in the contract slower. And a production holder (datahub's 10 s interval and 30 s lease) would still give up 10 s before its lease could end.
- **A separate `renewDeadline` option, as client-go has.** client-go needs it because its waiters count on their own clocks. Here the server's clock decides, so a third duration would only let a caller set a deadline that throws away part of the lease.
- **Stop at a fraction of the lease (ZooKeeper's 2/3) or with Redlock's drift allowance of 1 % plus 2 ms.** ZooKeeper's fraction is a connection timeout after which the client looks for another server, not the end of the session. The send-time count already leaves the one-way latency of the statement as a margin, which over a link is far larger than a clock-rate drift of a few parts per million.

## Consequences

- A holder over a slow link keeps its key for as long as the server keeps it. A holder whose server stopped answering works until `leaseDuration` after its last renewal, not two intervals: 30 s with the default, instead of 20 s with datahub's 10 s interval.
- `Partitionable` of the test contract gives `lostAfter`, each store's time after the grant at which a silent server loses the holder its lease. The lease-loss test checks that the key is still held 1 ms before it and lost at it: two intervals for the session stores and `DockerEngineStore`, `leaseDuration` for `SqlServerStore`.
- `DockerEngineStore`'s 500 ms subject interval over a remote engine (#6190) is not changed by this decision.

## Confirmation

- `src/lock-stores/sqlserver/sqlserver-store.test.ts`: "a holder whose renewals take longer than one heartbeat interval keeps its lease, as a renewal may take until the lease ends (#5973)" (each renewal's session comes 1.5 intervals late) and "a holder whose heartbeat wakes after its lease ended sends no renewal, and loses its lease" (a fake clock jumps past the lease).
- `src/lock-stores/sessions.test.ts`: the lease-loss test with `lostAfter`, for all five stores.
- Mutations, each run in memory by the write-test skill's `mutate.mjs` on the local engine, all caught: the old limit of two intervals (the renewal test and the `SqlServerStore` lease-loss row), a limit counted from the grant instead of the last renewal (the renewal test), a limit one interval past the lease (the lease-loss row), a session store's limit of three intervals (the `PostgresStore` lease-loss row), and no check of a late wake (the late-wake test).
- On the devbox engine after the change (ping avg 25-49 ms, Mac load 9-24): `processes.test.ts` for `SqlServerStore`, `PostgresStore`, `MysqlStore` and `MariadbStore` passed 40 of 40 in each of three runs, and `--test-name-pattern=SqlServerStore` passed 83 of 83. In that run three renewals took 501, 501 and 562 ms, past the 500 ms that the old limit gave them, and the holders kept their keys. The link was faster than in the failing run before the change, so the slow-link case itself is shown by the renewal test, whose sessions come 1.5 intervals late.
