# A SQL Server holder tries a failed renewal again until its lease can end

Tests changed on 2026-12-29 (#11961): "a holder whose heartbeat interval is longer than a second tries a failed renewal again after one second, as Consul does (#7017)" and `sqlserver-store.vanished-holder.test.ts` are deleted. The other two tests of a failed renewal stay.

Status: Accepted 2026-12-03 (backlog #7017).

Decision-makers: Ezz, on 2026-12-03, after the measurement in #7017 showed that the hazard is in the code but did not occur: "build it now". The cadence of the tries was decided by the zukhruf session of #7017 (a subagent of the #6308 sweep) from the leaders below.

A `SqlServerStore` holder renews its lease row each `heartbeatInterval`, and the server ends the lease `leaseDuration` after the last renewal, on its own clock ([ADR 0035](./0035-a-sql-server-key-is-a-lease-that-ends-unless-its-holder-renews-it.md)). Since [ADR 0042](./0042-a-sql-server-holder-stops-when-its-lease-can-end-not-two-heartbeat-intervals-after-its-last-renewal.md), a renewal that gets no answer may take until `leaseDuration` after the send of the last renewal that succeeded. But a renewal that failed with an error lost the lease at once: a connect that failed, a `ConnectionError` or a `RequestError` (`ECLOSE`, `ESOCKET`, `ETIMEOUT`), `ECONNRESET`, a deadlock victim, or a pool that gave no connection. The row on the server still had the rest of the lease, so no other store could take the key yet. The holder gave up a key that was still its own.

The measurement of #7017 on 2026-12-03:

- The test runs on the devbox engine: 1,297 renewals, 30 rejected (`ECLOSE` 19, `ECONNRESET` 11). Each rejection came after its holder had released (5) or had already lost its lease (24). No live holder lost a lease to a rejected renewal. The test subjects set tedious's `requestTimeout` to 0, so its 15 s limit cannot fire in a test.
- A probe in the shape of production (4 stores, 5 keys each, a lease of 30 s, a heartbeat of 10 s, tedious's `requestTimeout` of 15 s, two runs of 10 minutes at a Mac load of 18 to 90): 2,360 renewals, 0 rejections, 0 lost leases, p99 125 to 176 ms, max 325 ms.
- The hazard is in the code: with the default lease of 30 s and tedious's `requestTimeout` of 15 s, a renewal slower than 15 s rejects with `RequestError`, and the holder lost its key with about 15 s of the lease left.

The leaders that count the lease on the server try a failed renewal again until the lease's own time:

| Leader                             | After a failed renewal                                                             | Gives up                                                                   | Source                                                   |
| ---------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------- |
| Consul `api.Session.RenewPeriodic` | waits 1 s (`waitDur = time.Second`), keeps the error as `lastErr`, and tries again | when `ttl` passed since the last renewal that succeeded; returns `lastErr` | `api/session.go`:178-200 (14966b2a)                      |
| etcd `clientv3` lease              | opens a new keep-alive stream after `retryConnWait` (500 ms)                       | when `ka.deadline` passed, `TTL` after the last answer                     | `client/v3/lease.go`:85-86, 496, 549-550, 582 (d53e2e0e) |

## Decision

A `SqlServerStore` holder whose renewal fails with an error tries the renewal again, and loses its lease only when no renewal succeeded within `leaseDuration` of the send of its last renewal that succeeded (ADR 0042's deadline).

- **The tries come each second, or each `heartbeatInterval` when that is shorter.** Consul waits 1 s; etcd waits 500 ms. A holder whose interval is shorter than 1 s asked for renewals that often, and a try after a failure does not wait longer than a renewal after a success. Each wait counts from the failure, as Consul's does.
- **The holder loses its lease at the deadline, not at the first try after it.** Consul checks the deadline only before each try, so its last wait can pass the TTL. Here the wait before a try ends at the deadline, and each try is limited to the time that is left, as in ADR 0042, so the holder stops before the server can end the lease.
- **The cause of the loss names the deadline, and keeps the error of the last try as its own cause.** The signal aborts with `LeaseLostError`; its `cause` is `No renewal of "<key>" succeeded within the lease of <leaseDuration> ms.`, and that error's `cause` is the error of the last try, as Consul returns `lastErr`. When the last try got no answer before the deadline, that error is the `TimeoutError` of its limit. A holder whose heartbeat woke after the deadline with no failed try has no error under the deadline.
- **A renewal that runs and changes no row still loses the lease at once.** Another store took the key, so a try again cannot win it back. Consul returns `ErrSessionExpired` at once in the same case.
- **A released holder does not try again.** A release aborts the try in flight and the wait before the next one.

## Considered Options

- **Keep the loss at once.** The holder gives up a key that the server still keeps for it, and the work under the lease stops for a fault that a try one second later fixes.
- **Try again only on the errors of a connection** (`ESOCKET`, `ECONNRESET`, `ECLOSE`). The store takes its session from the caller, so it cannot know every driver's codes, and an error that a try again does not fix costs only the rest of the lease. Neither leader looks at the error.
- **Try again with a backoff.** Neither leader backs off, and a lease leaves only a few tries: a backoff gives fewer of them before the deadline.

## Consequences

- A holder whose renewals fail keeps its key until the deadline of ADR 0042, as a holder whose renewals get no answer does.
- A holder whose renewals keep failing sends one statement each second, or each `heartbeatInterval`, until the deadline: at most `leaseDuration / min(1 s, heartbeatInterval)` tries.
- The cause of a lost lease changes: a failed renewal gives the deadline error with the renewal's error under it, not the renewal's error itself.

## Confirmation

- `src/lock-stores/sqlserver/sqlserver-store.test.ts`, on the devbox engine. Each failed try is the error of a real tedious connect to a port where nothing listens, and the heartbeat runs on a fake clock:
  - "a holder whose renewal fails with an error keeps its lease, and its next try renews the row on the server and moves the end of the lease (#7017)": only the second try reaches the server, and the holder still holds its key 1 ms after the lease of the grant.
  - "a holder whose renewals keep failing with an error keeps its lease until leaseDuration after its last renewal that succeeded, and then loses it with a cause that names the deadline over the last error (#7017)": held 1 ms before the deadline, lost at it, at least two tries before it, none after it.
  - "a holder whose heartbeat interval is longer than a second tries a failed renewal again after one second, as Consul does (#7017)".
  - The first two failed before the change, with the lease lost at the first failed renewal. "A holder whose key another store took loses its lease at its next renewal" stays green.
- The lease-loss row of `SqlServerStore` in `src/lock-stores/sessions.test.ts` (a silent server, lost at `leaseDuration`) failed on a first version that waited a 0 ms timer after a try that the deadline cut, and so lost the lease after the deadline. The holder now loses the lease at once when the deadline has passed.
- Mutations, each run in memory by the write-test skill's `mutate.mjs` on the devbox engine, all caught: a loss at once on a renewal error, tries past the deadline, a try again on a takeover (the takeover test times out), a try that succeeds and does not move the deadline, tries after the loss, no second try before the deadline, a cause chain without the renewal's error, and a try again after a whole interval instead of one second.
- On the devbox engine after the change: `sqlserver-store.test.ts` and `sqlserver-store.vanished-holder.test.ts` passed 25 of 25, and `--test-name-pattern=SqlServerStore` passed 83 of 83.
