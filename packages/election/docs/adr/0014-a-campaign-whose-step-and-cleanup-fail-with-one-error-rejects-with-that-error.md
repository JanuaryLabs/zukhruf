# A campaign whose step and cleanup fail with one error rejects with that error

Status: Accepted 2026-11-30 (backlog #6538).

Decision-makers: the zukhruf session mutex-a6 decided the shape from the sources of [ADR 0012](./0012-a-task-failure-and-a-resign-failure-that-are-one-error-end-the-leader-selector-with-that-error.md) and the campaign's tests. Ezz gave the go for a change that a caller of `campaign()` sees ("Go, all of zukhruf", 2026-11-29), and chose a message of our own over V8's for two distinct failures ("Go, new message", asked for #6196 and #6537 together).

[ADR 0013](./0013-a-term-whose-two-steps-fail-with-one-error-ends-with-that-error.md) gave `Term` the rule of ADR 0012, and its third consequence left the campaign outside. Two steps of `src/leader-election.ts` cleaned up with `await using`, and only after a failure:

- `#attempt` tries the claim until it wins or the time is up; when that fails, `await using closing` freed the attempt.
- `#begin` hands a won claim to a term; when the caller left meanwhile or the watch failed to start, `await using giveUp` gave the claim up and then freed it. The stack's own dispose combined its two steps first, into a `SuppressedError` of the close's failure over the release's, and `await using` then wrapped that over the step's failure.

A backend whose lost connection rejects every call with one error fails all of these steps with it. Then `campaign()` rejected with a `SuppressedError` of that error in itself, or with a nest of it in itself two levels deep. TC39's DisposeResources has no identity check; Python (`errors.c:204-210`, `ExitStack`) and Java (`Throwable.addSuppressed`) refuse to suppress an exception under itself.

`cleanUpAfter` of ADR 0013 runs its cleanup whether or not its body failed. The campaign's cleanups run only after a failure, so they need the second half of that function on its own.

## Decision

`src/clean-up-after.ts` has a second function, `cleanUpAfterFailure(failure, cleanup, message)`. It runs `cleanup` and rejects with `failure`. When `cleanup` fails with `failure` itself, it rejects with `failure`; when with another error, it rejects with a `SuppressedError` whose `error` is that error and whose `suppressed` is `failure`, with `message`. `cleanUpAfter` runs on it, so the rule lives in one place. The package exports neither.

- `#attempt`: `cleanUpAfterFailure` of the step's failure and the close, with "The campaign failed while it tried its claim, and failed to free its attempt."
- `#begin`: `cleanUpAfterFailure` of the step's failure and a cleanup that is `cleanUpAfter` of the release and the close. The inner message is "The campaign failed to give its won claim up, and failed to free it."; the outer is "The campaign failed to begin the term of its won claim, and failed to give the claim up and free it."

Three distinct failures keep the shape that `await using` gave: a `SuppressedError` whose `error` is a `SuppressedError` of the close's failure over the release's, and whose `suppressed` is the step's. One error collapses at each level: a release and a close that fail with one error give that error as the cleanup's failure, and a cleanup that fails with the step's own error gives the step's error.

## Considered Options

- **Keep `await using` in the campaign.** ADR 0012 rejected this shape, and its reasons hold here: a caller unwraps an error from itself, which adds no fact.
- **One flat `SuppressedError` over the step's failure, with the release's and the close's failures in a list.** It changes the shape that a caller of three distinct failures reads today, for no fact the nest lacks. The nest is what `await using` and the stack give, and the tests of the campaign assert it.
- **The comparison written out at both places of the campaign.** Two more copies of the rule that `cleanUpAfter` holds; a change to the rule would need edits that can drift apart.
- **`cleanUpAfter` with a body that rethrows the step's failure.** It reads as if the body could succeed, and it needs a body for a failure that already happened.

## Consequences

- A caller that compares a rejection of `campaign()` with the failure it knows finds that failure when the cleanup failed with it too.
- The message of a `SuppressedError` from `campaign()` changes from V8's to the three above.
- A step whose error is also one of the release's or the close's, but not both, still appears twice in the nest: once as the outer `suppressed`, and once inside the inner `SuppressedError`. No error is suppressed directly under itself, so the rule holds; the tests do not cover this case.

## Confirmation

- `src/leader-election.test.ts`, describe "A campaign": "a step and a close that fail with one error make the campaign reject with that error, …", the `test.each` "a step that fails, and a close that fails with …" (two messages, and two errors of one message), the `test.each` "…, and a release and a close that fail with that one error, …" (a watch that fails to start, and a caller that leaves while the claim is won), and "a watch that fails to start, and a release and a close that fail with one other error, …"; describe "A campaign that its caller stops": the `test.each` "…, and a release and a close that fail with two errors, make the campaign reject with SuppressedErrors that say which steps failed". On the source of before this decision the 8 new cases failed and the other 110 tests passed; after it, `election` has 121 tests, 118 pass, 3 skipped, 0 failed (2026-11-30).
- The tests of three distinct failures, "a watch that fails to start gives the won claim up and frees it, …" and "a claim won after the caller left is given up and freed, …", pass unchanged.
- Mutations through the write-test `mutate.mjs`, 16 of 16 caught: in `cleanUpAfterFailure`, the identity check dropped, a comparison by message, the message dropped, the two arguments swapped, the cleanup's failure thrown alone; in `cleanUpAfter`, no cleanup after a failed body, and none after a body that succeeded; in `#attempt`, the close skipped, its failure wrapped in a new error, its message changed; in `#begin`, the inner pair swapped, the release or the close skipped, the two steps flattened into one cleanup, the inner or the outer message changed. The selector's own tests also catch the identity check dropped and the message dropped (`leader-selector.test.ts:262`, `:302`), so the move of `cleanUpAfter` onto `cleanUpAfterFailure` keeps ADR 0012 and 0013 proven.
