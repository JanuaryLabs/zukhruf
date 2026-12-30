# Code copied in this package

A fix in one copy goes into each copy, and the commit names each file.

**A scene in a thread with a small heap (tests, #10912).**

- Places: the test "a stream of 200,000 rows runs in a heap that cannot hold them" of `packages/sql/src/mssql/sqlserver-stream.test.ts` (the source) and the test "a line of 60 MB in 64 KB chunks and a short line after it decode in a thread whose heap holds at most 130 MB (the test takes about 0.3 GB of memory)" of `src/json-lines-decoder.test.ts` (the copy).
- Same: a `Worker` runs an inline script that imports the entry of the package, `resourceLimits.maxOldGenerationSizeMb` sets the heap, the script posts its result, and a heap that runs out rejects the wait with `ERR_WORKER_OUT_OF_MEMORY`.
- Differs: the copy starts the script with `eval` and puts the URL of the entry in its text, where the source has a `data:` URL and `workerData`. Both wait for the end of the thread and assert its messages and its exit code.
- A `--max-old-space-size` in `NODE_OPTIONS` overrides the limit of a thread, so both tests then prove nothing.
- The test "the memory that a long line in many chunks allocates grows with its length, not with its square" of the same file starts its thread and waits for it in the same way, with no heap limit: it has a thread of its own because V8 counts the allocated bytes of a whole thread.
- `inSmallHeap` in `packages/checkpoint/src/testing/small-heap.ts` and `inSmallHeap` in `packages/snapshot-differential/src/testing/small-heap.ts`, which three tests of `packages/snapshot-differential/src/snapshot-differential.test.ts` use, hold the same knowledge with a process and `--max-old-space-size`.
- Why it stays: test helpers of different packages stay copied ([root ADR 0001](../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md), rule 2), and the tests of this package cannot import `@testrig/containers`, which depends on it through `@zukhruf/docker`. The extraction is zukhruf #10931.
