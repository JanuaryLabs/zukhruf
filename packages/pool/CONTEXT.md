# Pool

One pool of workers for each computer. Every host sends its jobs to the store of the computer, and the owner lends its workers to them. The owner decides when workers start, how many run, when a worker is replaced, and when an idle worker is evicted.

## Language

**Job**:
Data: the input of one worker kind, which a caller sends to the store, and the output that the owner writes back. The owner lends one worker to the job until the job ends.
_Avoid_: Task, request, message

**Worker**:
A long-lived resource that does one job at a time, such as a coprocess that keeps a model loaded.
_Avoid_: Process (a worker can be a process, but the pool does not need one), resource, connection

**Lend**:
The pool gives a worker to one job. Only that job uses the worker until the job ends. The pool lends an idle worker first, from the lowest slot.
_Avoid_: Borrow (the job borrows; the pool lends), acquire, check out

**Slot**:
A place for one worker. A slot is empty, has a worker that starts, has a ready worker, has a worker that ended, has a worker that the pool stopped, or is in a back-off. A slot is empty again after the pool evicts its worker.
_Avoid_: Seat, entry

**Startup**:
The class that decides when the workers start: `OnDemand`, `Parallel`, `OrderedReady` or `LeaderFirst`.
_Avoid_: Strategy (a sizing is also a strategy), warm-up (the worker warms up; the startup decides when)

**Sizing**:
The class that decides how many workers run: `Fixed`, `Resources`, `HillClimbing` or `Gradient`.
_Avoid_: Size (a number), capacity (what the computer can give)

**Eviction**:
The class that decides when the pool may evict an idle worker: `NoEviction` or `IdleTimeout`.
_Avoid_: Idle timeout (one class of eviction), policy

**Evict**:
The pool closes an idle worker that its eviction lets go. The slot is then empty. The pool does not count an evicted worker as an exit.
_Avoid_: Retire (the sizing stops keeping a slot), reap, scale down, close (the worker closes)

**Capacity**:
The most workers the computer can give: one for each CPU, while each finds its memory free.
_Avoid_: Size, limit, ceiling (the ceiling of a sizing is its capacity)

**Computer**:
The input from which a sizing reads the capacity: the CPU count (`availableParallelism()`) and the free memory (`availableMemory()`). Production gives the functions of Node; a test gives a plain object.
_Avoid_: Machine, host (the host is the program that builds the pool), system, environment

**Window**:
The jobs that a sizing that learns measures at one number of workers: at least 20 jobs and 2 seconds.
_Avoid_: Sample (one job is one sample), batch

**Step**:
Three windows of a sizing that learns: at the size it has, at the size it tries (one more worker, or fewer), and at the size it has again. A step with fewer keeps every worker alive.
_Avoid_: Probe, trial, experiment

**Pause**:
The time that a sizing that learns waits after a step that changed nothing: one window, doubled for each such step in a row, up to 16 windows, with a random length of 0.5 to 1.5 times.
_Avoid_: Back-off (an eager pool waits a back-off before it replaces a worker), cooldown, delay

**Exit**:
The end of a worker. The pool learns of it from `exited()`, and replaces the worker.
_Avoid_: Death, crash (a crash is one kind of exit)

**Early exit**:
The exit of a worker that ran less than 10 minutes. A worker whose warm-up fails also exits early, and so does a worker that the owner kills at the kind's time limit. A worker that the owner kills because nobody needs its run (a cancel, a caller that left, an error of the owner itself while the worker runs) does not exit early: the pool stopped it, and an eager pool replaces it at once (ADR 0030).
_Avoid_: Crash loop (many early exits in a row make one)

**Back-off**:
The time that an eager pool waits before it starts a worker again after an early exit: 1 s, doubled for each early exit in a row, up to 60 s. In any pool, a job whose worker is unavailable waits it too, counted by the job's own failures in a row.
_Avoid_: Delay, cooldown, retry (the store runs a failed job again; the owner only tries an unavailable worker again within one run)

**Unavailable**:
A worker that is well but cannot serve now, because what it needs is busy: its `ready()` or `run()` rejects with `WorkerUnavailableError`, as a server answers HTTP 503. The owner keeps the job active, waits the back-off and tries again, until the kind's `expireInSeconds` (ADR 0029).
_Avoid_: Busy (a lent worker is busy with its job), throttled, transient error (any error can pass; only the worker knows this one does)

**Idle**:
A ready worker that no job has.
_Avoid_: Free, available

**Stats**:
The counts of the owner's workers that start, the idle workers, the lent workers, and the jobs that the owner took and that wait for a worker that starts, at the moment of one read. `pool.stats()` counts the jobs of the kind in the store instead.
_Avoid_: Metrics (a metric is measured over time), status (one value)

**Host**:
One running copy of a program that builds the pool. Several hosts on one computer build the same pool.
_Avoid_: Process, instance

**Owner**:
The one host on a computer that holds the workers of a pool. Leader election picks it.
_Avoid_: Leader (an election term), coordinator, master

**Standby**:
A host that offers its workers and does not own. It starts no workers until it owns.
_Avoid_: Follower, candidate (election terms), replica

**Store**:
The durable place of the jobs of a pool, which every host writes to: a SQLite file on one computer, a Postgres database across computers (not built yet, ADR 0025). A host reaches a SQLite store through two worker threads, one for its queue and one for its notifications (ADR 0028). The store opens at the first call of a `Pool` and at the start of `PoolWorkers`, after the check of its folder; an open that fails is tried again by the next call.
_Avoid_: Queue (one name in the store), database, broker

**Worker kind**:
The name, the revision and the job rules of a pool, with the types of its input and its output. `Pool` and `PoolWorkers` both take it.
_Avoid_: Worker class (the class that `create` builds), job type, task

**Revision**:
The integer of a worker kind that its author raises when `run` changes in a way that matters. Each revision has its own queue in the store. Once the store holds the queue of a higher revision, an older revision is deprecated: its hosts send no job and own no workers (ADR 0022).
_Avoid_: Version (a release of a package)

**Input**, **Output**:
The JSON data that a job takes and gives. A file goes by reference, never as bytes.
_Avoid_: Payload, arguments, result

**Caller**:
A host whose `run` waits for a job. The owner cancels a caller's job of a standard kind when the caller's program is gone, which it learns from a closed connection to the caller's pipe (ADR 0021). Off Linux, a refused connect is not proof: the owner then reads the caller's presence (`<store>.callers/<id>.presence`), and a caller that lives keeps its job (ADR 0021, amended for #5424). A host that only holds a job handle is not a caller.
_Avoid_: Client, sender, requester

**Job handle**:
The value that `start` and `handle(id)` give: the id of one job in the store, a wait for its output, and its cancel. Any host can make the handle of a job from its id until the store deletes the job. In the code: `JobHandle`, after Temporal's `WorkflowHandle`.
_Avoid_: Future, promise (a promise belongs to one host), AsyncResult (Celery's name), ticket

**Retention**:
The time that the store keeps a job after it settles: 7 days, pg-boss's default `deleteAfterSeconds` (ADR 0026). After the retention, the store deletes the job, and `result` of its job handle rejects with `JobNotFoundError`.
_Avoid_: Expiry (the kind's `expireInSeconds` limits one run), TTL, lifetime

**Shared job**:
A job of a kind whose policy is `exclusive`. Callers that give identical inputs share it.
_Avoid_: Singleton, deduplicated job

**Leave**:
The end of one caller's wait on a shared job, or `cancel()` of its job handle. The store does not change, and the job runs to its end for the other callers.
_Avoid_: Cancel (a cancel ends the job), detach

**Cancel**:
The end of a job that cannot be shared, by its caller or by `cancel()` of its job handle. The store drops the job when it waits, and the owner kills its worker when it runs.
_Avoid_: Abort (the caller's signal aborts, and the pool then cancels or leaves), revoke

**Wake**:
A notification through the store that tells a host to read the store: "a new job" for the owner, or "an output" with a job id for a caller.
_Avoid_: Signal, event, ping

**Backstop**:
The read of the store at a fixed interval that finds what no wake told: a lost wake, or a job that the store's monitor failed.
_Avoid_: Poll (a read with no wake at all), fallback

**Hand-over**:
The owner's clean exit. It stops fetching, finishes its running jobs, resigns and closes its workers.
_Avoid_: Failover (that follows the end of an owner), drain

**Heartbeat**:
The time that a running job stays with its owner after its last touch: 10 s, the least that pg-boss accepts (`attorney.js:578`). When the heartbeat ends, the store's monitor takes the job back, so a job of a dead owner goes back about 11 s after its last touch (ADR 0017).
_Avoid_: Lease, timeout (the kind's `expireInSeconds` limits one run), the election's heartbeat (the leader's signal on its pipe)

**Touch**:
The owner's write to the store that starts the heartbeat of one running job again, every 5 s (half the heartbeat), as pg-boss's `work` does (`manager.js:538`). A touch that affects 0 rows tells the owner that the store took the job back, for example by a cancel, and the owner kills the worker of the job.
_Avoid_: Ping, keep-alive, renew
