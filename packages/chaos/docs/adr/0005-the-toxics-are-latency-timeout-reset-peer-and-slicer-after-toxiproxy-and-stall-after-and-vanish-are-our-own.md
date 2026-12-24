# The toxics are Latency, Timeout, ResetPeer and Slicer after Toxiproxy, and StallAfter and Vanish are our own

Amended on 2026-12-24 (#7440): `Vanish` drops only the chunks of its input. It holds the end or the reset while the toxic is in place, and the end or the reset reaches the other side at the removal of the toxic. The chunks that it dropped stay dropped. This replaces, for the end and the reset, "drops" in the 2026-12-07 paragraph and in the table below, and it limits the table's "never learns that this side ended" to the time that the toxic is in place.

Amended on 2026-12-14 (#8211), Ezz's go: `limit_data` is now in the package as `LimitData`, after Toxiproxy's [limit_data.go](https://github.com/Shopify/toxiproxy/blob/main/toxics/limit_data.go). It passes `bytes` bytes of each connection on its stream, cuts the chunk that crosses the count, and then closes the connection with `stub.close()`, which now closes behind the chunks written ([ADR 0004](./0004-a-toxic-is-a-strategy-for-one-stream-of-each-connection-and-add-gives-a-disposable.md)). With `bytes` 0 or less, the first chunk closes it and no byte passes, as Go clamps `bytesRemaining` to 0. `StallAfter` stays our own: it keeps the connection open, which `limit_data` does not. This replaces, for `limit_data`, the sentence below that no consumer needs it. The same close now makes `Timeout`'s close wait for the later stages of its stream, as Toxiproxy's `timeout` does.

Amended on 2026-12-14 (#8211), Ezz's go: `slow_close` is now in the package as `SlowClose`, after Toxiproxy's [slow_close.go](https://github.com/Shopify/toxiproxy/blob/main/toxics/slow_close.go). Each chunk passes at once, and the end of its stream reaches the other side `delay` ms later. An error of the read waits too, since Toxiproxy closes its input for an end and for a read error alike. This replaces, for `slow_close`, the sentence below that no consumer needs it: the tokenshare lab wrote its own on the `Toxic` interface.

Amended on 2026-12-13 (#8095), Ezz's decision: the package uses Toxiproxy's vocabulary wherever it fits.

- `Slicer`'s `delay` is a whole number of microseconds, as Toxiproxy's `slicer` `delay` is. It refuses any other number with a `RangeError`, as it does for its sizes. This replaces the 2026-12-10 sentence below on milliseconds. A shared name with another unit misled readers: a `delay: 1000` copied from Toxiproxy ran 1000 times slower.
- What a toxic gets is a `ToxicStub`, Toxiproxy's name, in place of `Link`. In Toxiproxy, a link (`ToxicLink`) is the chain of the toxics of one direction of a connection.
- The second sentence of "The leaders" and the option "`Vanish` as `Timeout` with `timeout: 0`" missed a combination of two toxics. Toxiproxy's `slow_close` holds the end of a stream for its `delay`, so a `timeout` 0 and then a `slow_close` on the same stream is `Vanish` for that delay. The 2026-12-13 probe against Toxiproxy v2.13.0 showed it: after the client's `end()` or `destroy()`, the server learned nothing until the delay passed, and the other direction behaved the same. `Vanish` stays in the package as one class, because Ezz kept the package as it is. Its glossary entry names the Toxiproxy combination.

Amended on 2026-12-10 (#7793): `Slicer` refuses with a `RangeError` an `averageSize` or a `sizeVariation` that is not a whole number, as Toxiproxy's `SlicerToxic` holds both as `int`. Its `delay` stays any number of milliseconds: Toxiproxy's is a whole number of microseconds, a finer step than one millisecond.

Amended on 2026-12-07 (#3530, 22bcc494): `Vanish` drops each chunk and the end of its input, and of its errors only a reset (`ECONNRESET`, the code a probe showed when the gone side resets). Any other error of its input ends the connection, so the table's "drops the end and the error of its input" holds for a reset only.

Confirmed on 2026-11-30 (#6078): elt's move (elt 8e50f20a) proved the count for each connection enough, so no consequence below names a gap; see the README, "Decided in the review", items 8 and 9.

Status: Accepted 2026-11-28 (backlog #6078). Ezz approved the paper of 028f631b as written.

Decision-makers: Ezz, on 2026-11-28, for the six classes: "Latency, Timeout (0 = partition), ResetPeer, Slicer (Toxiproxy names), StallAfter, Vanish". The record also says: "Decided by the session from the leaders (not questions): ... both own faults ship (stallAfter for elt, vanish for mutex ADR 0035)". The zukhruf session of backlog #6078 proposes the options of each class; their names and units are in the "Open for the review" list of the README.

## The leaders

The toxics of [Toxiproxy](https://github.com/Shopify/toxiproxy#toxics), quoted from its README of 2026-11-28:

| Toxic        | Attributes                                             | What it does                                                                                                                                                                                                                 |
| ------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `latency`    | `latency`, `jitter` (ms)                               | "Add a delay to data on a single proxy stream. The delay is equal to `latency` +/- `jitter`."                                                                                                                                |
| `timeout`    | `timeout` (ms)                                         | "Stops all data from getting through, and closes the connection after `timeout`. If `timeout` is 0, the connection won't close, and data will be dropped until the toxic is removed."                                        |
| `reset_peer` | `timeout` (ms)                                         | "Simulate TCP RESET (Connection reset by peer) on the connections"; its `Pipe` waits for the first chunk, then `timeout`, then closes ([reset_peer.go](https://github.com/Shopify/toxiproxy/blob/main/toxics/reset_peer.go)) |
| `slicer`     | `average_size`, `size_variation` (bytes), `delay` (µs) | splits the data into small pieces, with a delay between them                                                                                                                                                                 |
| `limit_data` | `bytes`                                                | "Closes connection when transmitted data exceeded limit."                                                                                                                                                                    |
| `bandwidth`  | `rate` (KB/s)                                          | "Limit a connection to a maximum number of kilobytes per second."                                                                                                                                                            |
| `slow_close` | `delay` (ms)                                           | "Delay the TCP socket from closing until `delay` has elapsed."                                                                                                                                                               |

No toxic of Toxiproxy holds the data after a count of bytes and keeps the connection open: `limit_data` closes it. The README lists no toxic that keeps the other side open when one side closes.

## Decision

| Class        | What it does on its stream                                                                                                                                                                                     | The copy that it replaces                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `Latency`    | Each chunk and the end reach the other side `latency` ms after they arrived, in their order. Toxiproxy's `latency`.                                                                                            | testing `slowProxy`'s `slowDown(ms)`, on `upstream`                |
| `Timeout`    | Drops each chunk. After `timeout` ms it closes the connection. With `timeout: 0` it never closes, and an end or a close of a peer still goes through. Toxiproxy's `timeout`.                                   | mutex `proxyTo`'s `partition()`, on both streams with `timeout: 0` |
| `ResetPeer`  | At the first chunk, it waits `timeout` ms, then ends the connection with a TCP reset (`stub.reset()`). Toxiproxy's `reset_peer`.                                                                               | none now; the reset of #5655                                       |
| `Slicer`     | Splits each chunk into pieces of `averageSize` ± `sizeVariation` bytes, with `delay` between two pieces. Toxiproxy's `slicer`.                                                                                 | none now                                                           |
| `StallAfter` | Passes `bytes` bytes, then holds each later chunk and the end, and keeps the connection open. `reached` settles when the count is reached. Our own fault.                                                      | elt's `relay` `stallAfter(bytes)`, on `downstream`                 |
| `Vanish`     | Drops each chunk, and drops the end and the error of its input: the other side never learns that this side ended. Our own fault, for "a gateway ... for a client machine that is gone" (mutex `vanishingHop`). | mutex `vanishingHop`'s `vanish()`, on both streams                 |

- `StallAfter` and `Vanish` are our own terms; the README and [CONTEXT.md](../../CONTEXT.md) say so.
- `Timeout` with `timeout: 0` and `Vanish` differ only at the end of a side. `proxyTo` "stops the bytes but still forwards a close, so the end of the holder's session would reach the server" (the comment of `vanishingHop`). That close is the fact that mutex ADR 0035 tests, so both classes ship.
- `limit_data`, `bandwidth` and `slow_close` are not in the package: no consumer needs them. They are on the map as later.
- The `jitter` of `latency` is not in the package now: no consumer needs it, and a random jitter makes a test that reads the time unstable.

## Considered Options

- **`StallAfter` as `limit_data` with no close.** A name of Toxiproxy with another behavior would mislead a reader who knows Toxiproxy.
- **`Vanish` as `Timeout` with `timeout: 0`.** It forwards the close, and mutex ADR 0035 needs a close that never comes.
- **Only Toxiproxy's toxics.** elt and mutex then keep their copies.
- **The four toxics of Toxiproxy that the copies need, and the two faults of our own.** This option was selected.

## Consequences

| Copy today                | With the package                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `proxy.partition()`       | `proxy.add(new Timeout({ stream: 'upstream', timeout: 0 }))` and `proxy.add(new Timeout({ stream: 'downstream', timeout: 0 }))` |
| `proxy.slowDown(1_000)`   | `proxy.add(new Latency({ stream: 'upstream', latency: 1_000 }))`                                                                |
| `proxy.connections()`     | `serving.connections` of `@zukhruf/net`                                                                                         |
| `hop.vanish()`            | `Vanish` on `upstream` and on `downstream`                                                                                      |
| `await hop.stallAfter(1)` | `const stall = new StallAfter({ stream: 'downstream', bytes: 1 }); proxy.add(stall); await stall.reached`                       |

- elt's relays move later, after the release and the install of the package in elt. elt's `stallAfter` counts the bytes of all connections, holds only the connections that are open when it is reached, and resolves with the bytes that the client had sent. A toxic counts each connection alone and acts on later connections too ([ADR 0004](./0004-a-toxic-is-a-strategy-for-one-stream-of-each-connection-and-add-gives-a-disposable.md)). The move of elt's two tests proves that the per-connection count is enough, or it names the gap ("Open for the review").
- `Latency` delays the end too, so a client's end reaches the server late, as `slowProxy` does with `allowHalfOpen`.
