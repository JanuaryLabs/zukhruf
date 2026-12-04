# A job whose worker cannot serve now waits a back-off and tries again until the kind's time limit

Status: Accepted 2026-12-04 (backlog #7230).

Decision-makers: Ezz chose design B on 2026-12-04 in the elt session elt-29, from the research for #7230 (`~/.claude/scratch/research/elt-7230-vision-capacity.md`, "DECIDED 2026-12-04 (Ezz): design B"), over a retry delay of the kind (A), a requeue that costs no attempt (C) and a retry inside the worker (D). The elt session elt-29 decided the rest from the research: the same worker after a run, no sizing sample for a run the worker could not serve, and the failure with the last error before the time limit. The same session decided that a wait ends with the owner's term and fails the job's attempt, so the store's retry hands the job to the next owner, as BullMQ moves a rate-limited job back to wait.

A worker can be well and still unable to serve now. On 2026-11-30, Vision on one Mac was full for 23 minutes, because other programs held its slots. elt's Vision workers failed 590 reads and 31 warm-ups. The owner failed each job at once, the store ran it again at once (`retryLimit: 1`, no retry delay), and the job failed for good. Each of the 48 files of those jobs read well later. The pool had one rule for every failure: ADR 0005 and ADR 0010 give each failure to the job that caused it. A full Vision is not caused by the job.

Only the worker can know that it cannot serve now: elt's Swift helper holds Vision's error domain and code. Only the owner can decide what the job does then: it owns the job's attempt, the kind's time limit, the touches and the back-off of its slots. The pool never learns of Vision. It needs one generic error class, which the worker throws.

The leading job systems let the failing side classify the error, and the queue then waits by the class. HTTP's 503 (RFC 9110 §15.6.4) is "a temporary overload … likely alleviated after some delay". BullMQ moves a job whose worker throws `Worker.RateLimitError` back to wait "without being marked as failed". The AWS SDK finds a throttling error by its name. HikariCP keeps a waiting caller while it creates a connection again after a back-off, up to `connectionTimeout` (ADR 0010).

## Decision

`ready()` or `run()` of a worker rejects with `WorkerUnavailableError` when the worker cannot serve now. The owner keeps the job, waits a back-off, and tries again. Every other error fails the job at once, as before.

- The pool exports `WorkerUnavailableError` with a brand, so an error of another copy of the package is recognized (ADR 0027).
- The job waits the back-off of a slot (ADR 0005): 1 s, doubled for each such failure of the job in a row, up to 60 s. The same constant counts both, in [src/slots.ts](../../src/slots.ts).
- After a failed warm-up, the job tries again on a new worker: the warm-up killed and closed the worker, and the slot counts an early exit (ADR 0010). After a failed run, the job tries again on the same worker: the worker is well.
- The job stays active while it waits. The owner touches it every 5 s, as for a running job.
- The limit is the kind's `expireInSeconds`, counted from the fetch. When the next wait would reach it, the owner fails the job with the worker's last `WorkerUnavailableError`. So the failure says why, not "handler execution exceeded". The store then runs the job again by the kind's `retryLimit`.
- A run that the worker could not serve is no sample of the sizing: it did no job. A sizing that learns would count it as fast work, and add workers to a resource that is full.
- The store does not change. pg-boss 12's `fail()` takes no delay and no class, and sqlite-queue keeps pg-boss's operations (sqlite-queue ADR 0002).

## Considered Options

- **A retry delay of the kind (A).** pg-boss's `retryDelay`, `retryBackoff` and `retryDelayMax` would wait between attempts. A file that cannot be read would wait as long, so a few broken files would hold up the jobs behind them. It does not tell the classes apart.
- **A requeue that costs no attempt (C), as BullMQ's.** pg-boss 12 has no such operation, so sqlite-queue would leave pg-boss's contract.
- **A retry inside the worker (D).** The wait would hide from the owner's time limit, from the stats and from the sizing, and would copy the back-off.

## Consequences

- With `expireInSeconds: 900` and `retryLimit: 1`, a job survives about 30 minutes of a full resource.
- A worker of a host must throw `WorkerUnavailableError` itself. elt's Vision worker maps its helper's signal to it (#7230, step 2).
- The wait holds the slot, so the slot serves no other job meanwhile. A full resource serves none either.
- When the owner's term ends during a wait, by a shutdown or a hand-over, the job fails its attempt with the worker's last `WorkerUnavailableError` at once. The hand-over waits for the running jobs, so it does not wait for the back-off or the kind's time limit. The store's retry, by `retryLimit`, gives the job to the next owner.
- In an eager pool (`LeaderFirst`), the slot's restart back-off after a failed warm-up (ADR 0010) and the job's back-off count separately. So a warm-up can start while the job waits. No test covers it.
- The rule of ADR 0005 and ADR 0010, that each failure goes to the job that caused it, still holds for every other error.

## Confirmation

- [src/pool-workers.test.ts](../../src/pool-workers.test.ts), "PoolWorkers keeps a job whose worker cannot serve now, on a fake clock": a warm-up that cannot serve twice makes the job wait 1 s and then 2 s, on a new worker each time, and the job completes with `retryCount` 0; a run that cannot serve once waits 1 s and runs again on the same worker; a worker that never serves keeps the job active to 31 s and then fails it with its own error, within the 60 s of the kind; a plain `Error` fails at once and the store retries it by `retryLimit`; a job that waits when the PoolWorkers dispose fails its attempt with the worker's error, the store holds it for a retry, and the disposal ends while the clock stands still.
- [src/errors.test.ts](../../src/errors.test.ts) recognizes a `WorkerUnavailableError` of a second copy of the package.
- Mutations of the owner and of the brand, each caught: the owner of the commit before (3 tests fail), no wait (3 fail), no check of the time limit (1 fails), every error kept (1 fails), a new worker after a run that cannot serve (1 fails), no brand (1 fails), the key of another class (1 fails), a wait that the end of the term does not end (1 fails, by the test's time limit, as the disposal never ends on a clock that stands still).
- The research for #7230 holds the sources: RFC 9110 §15.6.4, BullMQ's rate-limiting guide, smithy-typescript's `service-error-classification`, and pg-boss 12's `index.d.ts:70`.
