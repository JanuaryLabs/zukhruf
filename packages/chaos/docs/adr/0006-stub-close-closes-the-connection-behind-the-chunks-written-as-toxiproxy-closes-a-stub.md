# stub.close() closes the connection behind the chunks written, as Toxiproxy closes a stub

Status: Accepted 2026-12-14 (backlog #8211).

Decision-makers: Ezz, on 2026-12-14, who chose "Close like Toxiproxy" over shipping `SlowClose` alone, when told that `stub.close()` drops the bytes a toxic wrote just before it and that `Timeout`'s close would then also wait for later toxics.

## Context

`LimitData`, Toxiproxy's `limit_data`, lets a count of bytes through and then closes the connection. In Toxiproxy the bytes before the limit always arrive. In this package they did not: `stub.write(chunk)` resolves when the next stage takes the chunk, not when it reaches the socket, and `stub.close()` destroyed both sockets at once. A toxic that wrote 3 bytes and then called `close()` delivered `''` to the client in 4 of 4 runs, also with a `Latency` after it (probe of #8211, 2026-12-14). Ending the stream in place of a close does not do it: the receiver gets only a FIN, and the other stream stays open, which is not "Closes connection".

## Decision

`stub.close()` works as Toxiproxy's `ToxicStub.Close()`, which closes the stub's output channel ([toxics/toxic.go](https://github.com/Shopify/toxiproxy/blob/main/toxics/toxic.go) `Close`):

- The close goes into the stream behind the chunks that the toxic wrote, once. A `stub.write` after it rejects, as `WriteOutput` fails with "output already closed".
- The close passes each later stage as an end does, as each Toxiproxy toxic calls `stub.Close()` when its input gives `nil`. So a later stage that holds the end (a `Latency`, a `SlowClose`) holds the close.
- When the close reaches the socket that receives, that socket ends, and once it has flushed what it was given, both sockets of the connection are destroyed, as Toxiproxy's `write` runs `io.Copy(dest, link.output)` and only then `dest.Close()` ([link.go](https://github.com/Shopify/toxiproxy/blob/main/link.go) `write`).
- `stub.reset()` still acts at once: Toxiproxy sets `SetLinger(0)` on both sockets of a link with `reset_peer` (link.go `Start`).

## Considered Options

- **Keep the immediate close, and give `LimitData` an end in its place.** The receiver gets a FIN and the other stream stays open, so the toxic would carry Toxiproxy's name with another behaviour, which [ADR 0005](./0005-the-toxics-are-latency-timeout-reset-peer-and-slicer-after-toxiproxy-and-stall-after-and-vanish-are-our-own.md) rejects.
- **Ship `SlowClose` alone, and leave `limit_data` to hosts.** The tokenshare lab keeps its own copy, and every host toxic that writes and then closes keeps losing its last write.

## Consequences

- `Timeout`'s close now passes the later stages of its stream: a later `Latency` delays it, and a later `Vanish` holds it, as in Toxiproxy. With no later stage, the peers see the close at `timeout` ms as before; every `Timeout` test passed unchanged.
- A host toxic that calls `close()` now delivers what it wrote first.
- The wait for the flush before the destroy has no test that fails without it: `pipeline` waits for `drain` before it pulls the next item, so in every probe the bytes were in the kernel before the close came (a 16 MiB write, a large tail write and a paused reader all lost no byte). The wait stays because Toxiproxy's `io.Copy` does the same.

## Confirmation

- Red, then green: the test "stub.close() after a write, with no stage / a Latency after it, delivers the bytes written and then ends both sockets" in `src/proxy.test.ts` received `''` in place of `'last'` on the old close, in both rows, and passes now.
- `src/toxics/limit-data.test.ts` was red on the old close and passes now.
- Mutations (write-test's `mutate.mjs`, 2026-12-14): the old immediate destroy put back is caught by 3 tests; a closed input sent on as an end, a `LimitData` that does not cut the chunk that crosses the count or does not close at the count, and a later stage that holds the close forever are each caught. The flush wait survives, as Consequences says.
- `chaos:test`: 50 tests, 50 pass.
