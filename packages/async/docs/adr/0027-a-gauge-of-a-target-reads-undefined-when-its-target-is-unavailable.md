# A gauge of a target reads undefined when its target is unavailable

Status: Accepted 2026-12-25 (backlog #10397, an item of elt).

Decision-makers: Ezz, on one split that the evidence did not decide (2026-12-25): a gauge "reads `undefined` when its target is unavailable, through a new template class `TargetGauge`", and not the text `'unavailable'`. The elt session that planned the extraction and the agent that built it, for the place, the template class, the bound of the type and the tests.

A gauge can read a target that is not always there: a file that its app has not made yet, a folder on a disk that is unplugged, a database that this process may not open. One observation of such a target has three results, not two:

1. **A reading.** The target is there, and it gave a value.
2. **The target is unavailable.** It is missing, or it is kept from this process. This is a fact about the target, and the read found it.
3. **The read failed.** The read says nothing about the target, for example a disk I/O error or a timeout.

`Gauge` has a place for two of them: a value, and a failure. A failed gauge keeps its last value ([ADR 0008](./0008-a-change-watcher-reads-gauges.md)), which is right for result 3: a locked database that opens again with the same version did not change. It is wrong for result 2. A file that was removed and made again with the value that it had before is a new file, and its consumer must read it. A probe on 2026-12-25 ran one script through a real `ChangeWatcher`: v1, away, away, v1, an I/O error, v1.

| Gauge                                      | Outcomes                                                |
| ------------------------------------------ | ------------------------------------------------------- |
| fails while its target is away             | changed, failed, failed, unchanged, failed, unchanged   |
| reads `undefined` while its target is away | changed, changed, unchanged, changed, failed, unchanged |

Four places of elt already turned result 2 into a value, each with its own catch: the gauges of a Parquet folder, of the files of a macOS app and of the database of a macOS app, and the presence of a local folder. Each gave the text `'unavailable'`. That is the semipredicate problem: one return value is data and status at once, as `indexOf` gives -1. In three of the places a real value is text too, so the type cannot keep the two apart.

The leaders keep the three results apart:

- client-go: `GetByKey(key string) (item interface{}, exists bool, err error)` (`tools/cache/store.go`). Absence is a result beside the error, as in Go's comma-ok form.
- Prometheus, [Writing exporters, "Failed scrapes"](https://prometheus.io/docs/instrumenting/writing_exporters/#failed-scrapes): an exporter whose target does not answer can give a `myexporter_up` metric of 0 or 1. The scrape succeeds, and the target that is down is a value.
- Kubernetes: a probe gives a `Result` of `success`, `warning`, `failure` or `unknown` (`pkg/probe/probe.go`), beside the `error` of a probe that could not run.
- Airbyte CDK: `check_availability(...) -> Tuple[bool, Optional[str]]` (`airbyte_cdk/sources/streams/availability_strategy.py`). An unavailable stream is a result with its reason, not an exception.
- chokidar 3.6.0 does not emit an `ENOENT` or an `ENOTDIR` as an error, and emits an `EPERM` or an `EACCES` unless `ignorePermissionErrors` is set (`index.js:642-650`).
- This package: the gauge of a collector's key is `undefined` when the read did not give the key, so a key that appears or disappears changes (`src/collector.ts`, ADR 0008).

## Decision

A gauge reads `undefined` when its target is unavailable, through a template class (a base class that owns the fixed steps, and leaves the variable ones to its subclasses):

```ts
abstract class TargetGauge<V extends Exclude<Value, undefined>> extends Gauge<
  V | undefined
> {
  protected abstract readTarget(check: Check): Promise<V>;
  protected abstract unavailable(error: unknown): boolean;
  protected read(check: Check): Promise<V | undefined>;
}
```

- **`readTarget` reads the value, and `read` has the one catch.** When `readTarget` throws and `unavailable(error)` is true, the value is `undefined`. Each other error fails the gauge, unchanged.
- **The subclass says which errors mean unavailable.** That is what the target knows: a file system has error codes, and a store has an error class. The gauge asks only about an error that the read threw. It never checks the target before the read, because the target can go away between the check and the read.
- **The type of a reading cannot contain `undefined`.** The compiler refuses `TargetGauge<number | undefined>`, so `undefined` has one meaning. `null` stays free for a target that is there and has no value.
- **The rest is a gauge.** It reads one time in a check, a `Group` and a `ChangeWatcher` take it as they take any gauge, and a target that is unavailable at the first check changed, as each gauge that the first check reads.

## Considered Options

- **The text `'unavailable'`** (the state before, in the four places). The type of the gauge does not say that it is there, and a gauge that reads text can give the same text as a value.
- **Fail the gauge, and let the consumer decide.** The table above shows the cost: the return of the target with its old value is `unchanged`. A consumer also cannot tell result 2 from result 3 without the error classes of each target.
- **A fourth outcome, `unavailable`, beside changed, unchanged and failed.** Each consumer of a `ChangeWatcher` would get a case that most gauges never give, and a group would need a rule for a member that is unavailable. A value needs neither.
- **A function that takes the read and the test of the error.** One of the four places keeps an open database between its reads. A class has a place for that state, and `Gauge` and `Collector` are template classes too.
- **An `unavailable` that catches missing and denied files by itself.** One of the places reads SQLite, and its error is a class and not a code. The target knows its errors, and this package does not.
- **The name `StoreGauge`.** "Store" is the word of elt. This package has no stores.
- **A package of its own, or `@zukhruf/fs`.** The rule is about a gauge, and the target is not always a file.

## Consequences

- `TargetGauge` and the term target gauge are new in this package (see [CONTEXT.md](../../CONTEXT.md)).
- The value does not say why the target is unavailable. A consumer that needs the reason gets it from its own read of the target.
- A change watcher still sees only what is there at a check. A target that goes away and comes back with its old value between two checks is `unchanged`.
- The four places of elt move onto the class in the release that brings it there, and the text `'unavailable'` goes, with no alias.

## Confirmation

- `src/target-gauge.test.ts` runs a gauge of the size of a real file through a real `ChangeWatcher`: a file that is away at the first check changed, is unchanged while it stays away, and changed when it appears; a file that comes back changed, also with its old size; a link that points to itself (`ELOOP`) fails the gauge with the error of `stat` itself, and the gauge keeps its last value; a read that gives a value does not ask `unavailable`; a gauge that reads a target gauge gets `undefined`, and a group of the two does not fail; a reading of `null` is not an unavailable target, and the compiler refuses a reading typed `undefined`.
- The mutation script of the write-test skill ran 8 mutants of `src/target-gauge.ts` on 2026-12-25, and all 8 were caught: no catch, a catch of every error, a wrapped error, `unavailable` asked before the read, `null` for `undefined`, the last value kept while the target is away, a new value at each check while it is away, and a bound that lets `undefined` be a reading (caught by the compiler).
- The program of the README section "Watch a target that can be unavailable" printed `changed`, `changed`, `unchanged`, `changed`. The same program with `Gauge` printed `changed`, `failed`, `failed`, `unchanged`.
