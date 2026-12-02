# A weighted acquire takes its permits at the head of the line

Status: Accepted 2026-12-01 (backlog #6848). Built 2026-12-01 in `src/semaphore/semaphore.ts` (ef47e5ad). Ezz put it in the first release: "weighted acquire for now".

Decision-makers: Ezz decided that it ships now; the zukhruf session 550d4ce3 chose the rules below from the leading systems.

## Context

Some holders use more of a resource than others: a test that starts an OpenSSH server costs more of a host than a test that adds two numbers. A weight lets one caller take n permits of a semaphore at once, so the bound counts the cost, not the number of callers.

| System                                   | Call                                             | How it takes n                                                                                           | Order                                                                                                                                                                                           |
| ---------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Go `x/sync/semaphore.Weighted`           | `Acquire(ctx, n)`, `TryAcquire(n)`, `Release(n)` | All n at once, in memory                                                                                 | First in, first out; "a large waiter blocks smaller ones", so a waiter that needs many permits is never starved; a request larger than the size is never queued and fails when its context ends |
| Apache Curator `InterProcessSemaphoreV2` | `acquire(qty)`, `acquire(qty, time, unit)`       | One lease after the other; it keeps the leases it has and returns all of them when it fails or times out | "Mostly fair": it leaves its mutex between two leases, so another caller can pass                                                                                                               |
| cargo-nextest                            | `threads-required = n` in a test's settings      | The scheduler starts the test when n of its threads are free                                             | The scheduler's order                                                                                                                                                                           |
| .NET `SemaphoreSlim`                     | `Release(n)` only                                | No weighted wait                                                                                         | Not applicable                                                                                                                                                                                  |

## Decision

`acquire({ signal, weight })` and `tryAcquire({ weight })` take `weight` permits, 1 when no weight is given. One `Permit` holds them all, and its dispose gives all of them back: a permit is never given back in part.

The holder of the line key ([ADR 0038](./0038-a-semaphore-holds-a-line-key-and-one-key-for-each-permit-through-the-mutex.md)) takes free permit keys until it holds `weight` of them, and waits for the rest while it keeps the line. Thus no caller behind it takes a permit before it, as in Go: a heavy caller is never starved by light ones. It keeps the keys it already holds while it waits, as Curator does; nobody behind it could take them anyway.

A cancelled acquire gives back each key it holds and leaves the line, so the semaphore is as it was before the call, as in Go. `tryAcquire({ weight })` takes all of the permits or none: when fewer than `weight` are free, it gives back what it took and returns `undefined`.

A `weight` that is not a positive integer, or that is larger than `permits`, throws a `RangeError` at once. Go waits for the context to end on a weight that can never be granted; a call that can never succeed is a mistake of the caller, so the semaphore says so at once.

Three cases that this record left open, as built (#6848):

- A key that the head already holds and then loses while it waits for the rest stays in the permit, so the permit's `signal` is already aborted with `LeaseLostError` when the call resolves.
- A loss of the line key while the head waits does not stop the wait: the line only orders the callers, and the permits keep the bound.
- When a weighted acquire fails or is cancelled, the head gives back the keys it holds before it releases the line, so the next head finds them free.

## Considered Options

- **Take the permits at the head of the line, keep the line (chosen).** Go's order, with Curator's way to take leases one at a time over a store.
- **Take one permit, leave the line, come back for the next (Curator).** Callers can pass between two permits, and a heavy caller can wait for ever behind light ones. Rejected.
- **A weight only in the host (nextest's scheduler).** Every host would write the same rule, and two hosts on one semaphore would not share it. Rejected.

## Consequences

- A heavy waiter at the head of the line makes light callers behind it wait, even while some permits are free. That is the price of never starving it, as Go documents.
- The permit's `signal` aborts when the lock store may grant any one of its keys to another holder.
