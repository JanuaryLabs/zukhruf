# A term whose two steps fail with one error ends with that error

Superseded in part on 2026-11-30 (#6538) for its third consequence. The campaign no longer frees with `await using`: `#attempt` and `#begin` of `src/leader-election.ts` clean up with `cleanUpAfterFailure` of `src/clean-up-after.ts`, so a campaign whose step and cleanup fail with one error rejects with that error ([ADR 0014](./0014-a-campaign-whose-step-and-cleanup-fail-with-one-error-rejects-with-that-error.md)).

Status: Accepted 2026-11-29 (backlog #6537).

Decision-makers: the zukhruf session mutex-a6 decided from the sources of [ADR 0012](./0012-a-task-failure-and-a-resign-failure-that-are-one-error-end-the-leader-selector-with-that-error.md). Ezz chose a message of our own over V8's for two distinct failures, the one split that the sources leave open ("Go, new message", asked for #6196 and #6537 together).

[ADR 0012](./0012-a-task-failure-and-a-resign-failure-that-are-one-error-end-the-leader-selector-with-that-error.md) decided that a leader selector whose task and resign fail with one error ends with that error. Its Consequences left `Term` outside. Two steps of `src/term.ts` freed the claim with `await using` after another step:

- `#giveUp` stops watching, records a clean shutdown, and gives the claim up; on a failure, `await using closing` freed the claim.
- `#freeLost` stops watching a lost claim; `await using freeing` freed the claim after it.

A backend whose lost connection rejects every call with one error fails both steps with that error. Then `term.resign()` rejected with a `SuppressedError` whose `error` and `suppressed` were both that error, and a lost term warned with a `TermWarning` whose `cause` was that `SuppressedError`. The sources of ADR 0012 give the rule for these two steps too: TC39's DisposeResources has no identity check, and Python (`errors.c:204-210`, `ExitStack`) and Java (`Throwable.addSuppressed`) refuse to suppress an exception under itself.

With `#lead` of `src/leader-selector.ts`, these are three places of one piece of knowledge: run a step, then a cleanup, and when both fail, compare the two failures. The third place is the time to extract it.

## Decision

`#giveUp` and `#freeLost` compare their two failures by identity, as `#lead` does:

- **The same object:** `resign` rejects with that error, and the `cause` of a lost term's `TermWarning` is that error.
- **Two objects**, even of one class and one message: a `SuppressedError` whose `error` is the failure to free and whose `suppressed` is the failure of the step before, with a message that names both steps:
  - `#giveUp`: "The term failed to give its claim up, and failed to free it."
  - `#freeLost`: "The lost term failed to stop watching its claim, and failed to free it."

The three places call one function, `cleanUpAfter(body, cleanup, message)` of `src/clean-up-after.ts`. It runs `body`, then `cleanup` whether or not `body` failed, and applies the rule when both fail. The package does not export it.

## Considered Options

- **Keep `await using` in `Term`.** ADR 0012 rejected this shape for the selector, and the reasons hold here: a caller unwraps an error from itself, which adds no fact.
- **V8's message, "An error was suppressed during disposal".** It does not say which steps failed. Ezz chose our own message.
- **The comparison written out at each place.** Three copies of one rule: a change to the rule would need three edits that can drift apart.
- **Export `cleanUpAfter`, or move it to `@zukhruf/async`.** All three callers are in this package. A shared home waits for a caller outside it.

## Consequences

- A caller that compares a rejection of `resign` with the failure it knows finds that failure when both steps failed with it. A handler of `TermWarning` finds it as the `cause`.
- The message of a `SuppressedError` from `resign` and from a lost term changes from V8's to the two above. The message of a `TermWarning` ends with the message of its `cause`, so a warning of two failures reads "…, and it ends anyway: The lost term failed to stop watching its claim, and failed to free it."
- The campaign still frees with `await using`: `#attempt` and `#begin` of `src/leader-election.ts` can suppress one error under itself. That is backlog #6538.

## Confirmation

- `src/leader-election.test.ts`, describe "A term that its leader resigns": "a resign whose release and close fail with one error rejects with that error, not with the error suppressed under itself" was red before the change (`SuppressedError: An error was suppressed during disposal` where the `Error` was expected) and is green after it. A `test.each` "a resign whose release fails, and whose close fails with …" has a row with two messages and a row with two errors of one message; both assert `error`, `suppressed` and the message, and both were red on V8's message.
- Describe "A term that its backend takes away": "a lost term whose watch fails to stop and whose claim fails to free with one error …" and its `test.each` of two errors, red and green in the same way.
- Mutations through the write-test `mutate.mjs`, each caught: in `cleanUpAfter`, the old `SuppressedError` of one error in itself; every second failure collapsed into the first; a comparison by message; the failure of the cleanup alone; the two arguments swapped; the cleanup skipped after a failed body; the message dropped. At the places that call it: the message of `#giveUp` or of `#freeLost` changed, and in `#freeLost` the free or the stop of the watch skipped. The selector's test of two errors now asserts its message too: a dropped or changed message passed it before.
- `election` tests on 2026-11-29: 113 tests, 110 pass, 3 skipped, 0 failed.
