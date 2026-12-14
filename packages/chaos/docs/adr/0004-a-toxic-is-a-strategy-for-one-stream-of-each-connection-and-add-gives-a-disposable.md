# A toxic is a strategy for one stream of each connection, and add gives a disposable

Superseded in part on 2026-12-14 (#8211) for `close()` in item 2. `stub.close()` now closes the connection behind the chunks that the toxic wrote, as Toxiproxy's `ToxicStub.Close()`, and `stub.reset()` still acts at once ([ADR 0006](./0006-stub-close-closes-the-connection-behind-the-chunks-written-as-toxiproxy-closes-a-stub.md)).

Amended on 2026-12-13 (#8095): the type `Link` is now `ToxicStub`, Toxiproxy's name for what a toxic gets, and `pipe(chunks, stub)` keeps its shape. The text below keeps the old name `Link` as it was decided ([ADR 0005](./0005-the-toxics-are-latency-timeout-reset-peer-and-slicer-after-toxiproxy-and-stall-after-and-vanish-are-our-own.md)).

Superseded in part on 2026-12-07 (#3530) for item 1 and item 3: `pipe(chunks, link)` returns `Promise<void>`, and writes each chunk that reaches the other side with `link.write(chunk)`, which resolves when the next stage takes it. This is Toxiproxy's `Pipe(stub)` and `stub.WriteOutput`: a toxic that drops data, as `timeout` and `reset_peer` do, never writes to `stub.Output`, and the link needs no other kind of toxic ([toxics/timeout.go](https://github.com/Shopify/toxiproxy/blob/main/toxics/timeout.go), [toxics/reset_peer.go](https://github.com/Shopify/toxiproxy/blob/main/toxics/reset_peer.go), [toxics/toxic.go](https://github.com/Shopify/toxiproxy/blob/main/toxics/toxic.go)). An `AsyncIterable<Buffer>` output made `Timeout`, `ResetPeer` and `Vanish` generators that yield nothing, which ESLint's `require-yield` reports; Ezz ruled on 2026-12-07 that no directive and no config exception may hide it. The proxy never gave the iterable to `pipeline` or `Duplex.from`: each stage reads it into the channel of the next stage, which `link.write` now does. Rejected: a union of a transform toxic and a sink toxic. A toxic that drops each chunk still sends the end on (`Timeout`) or holds it (`Vanish`), so it has an output, and `StallAfter` and `Slicer` pass some chunks and hold others: the count of chunks that a toxic writes is data, not a kind.

Superseded in part on 2026-11-28 (#6078) for the members of `Link`. `Link` also has `signal`, an `AbortSignal` that aborts at the removal of the toxic, and at the disposal of the proxy, as Toxiproxy's `stub.Interrupt`: `chunks` then ends, `pipe` gives what it holds at once and returns, and each chunk that it did not take goes on. When `pipe` returns after it took the end of its input, the end goes on too. Ezz decided it in the build ("Add Link.signal"): with only `clock`, `reset()` and `close()`, a toxic cannot learn of its removal, so item 5 below cannot hold. `StallAfter` holds an end forever but must give it on at its removal, and Toxiproxy's latency writes its held chunk at `Interrupt`.

Status: Accepted 2026-11-28 (backlog #6078). Ezz approved the paper of 028f631b as written.

Decision-makers: Ezz, on 2026-11-28, for the shape. The record says: "interface Toxic (a Transform per direction, Strategy) with classes Latency, Timeout (0 = partition), ResetPeer, Slicer (Toxiproxy names), StallAfter, Vanish; proxy.add(toxic) returns a Disposable". The zukhruf session of backlog #6078 proposes the method of the interface and what a removal does, from Toxiproxy's source. The default of the stream is in the "Open for the review" list of the README.

A test adds a fault in the middle of its run: mutex's subjects partition a connection that is already open, and elt stalls a batch after its first byte. Thus a fault acts on the connections that are open, and the test removes it when it is done.

## The leaders

| Toxiproxy                                                                                                                                                                                                                             | What it does                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| A toxic has `Pipe(stub *ToxicStub)`: it reads the chunks of the stub's input and writes chunks to its output ([toxics/latency.go](https://github.com/Shopify/toxiproxy/blob/main/toxics/latency.go))                                  | one toxic is one stage of one direction of one link                                     |
| `stream`: "link direction to affect (defaults to `downstream`)" ([README](https://github.com/Shopify/toxiproxy#toxics))                                                                                                               | `upstream` is from the client to the server, `downstream` from the server to the client |
| `chainAddToxic` and `chainRemoveToxic` loop over `c.links` and add or remove the toxic on each link of its direction ([toxic_collection.go, about lines 273-333](https://github.com/Shopify/toxiproxy/blob/main/toxic_collection.go)) | an add and a removal act on the connections that are open, and on each later one        |
| On `stub.Interrupt`, the latency toxic writes the chunk that it holds with no delay, "Don't drop any data on the floor" ([toxics/latency.go, about lines 45-48](https://github.com/Shopify/toxiproxy/blob/main/toxics/latency.go))    | a removal does not lose the chunks that a toxic holds                                   |
| `POST /proxies/{proxy}/toxics` and `DELETE /proxies/{proxy}/toxics/{toxic}`                                                                                                                                                           | the add gives a name, and the removal takes it                                          |

## Decision

1. `Toxic` is an interface: the Strategy (GoF) of one stream. It has `stream`, `'upstream'` or `'downstream'`, and `pipe(chunks, link)`. `pipe` gets the chunks of one direction of one connection as an `AsyncIterable<Buffer>`, and gives the chunks that reach the other side, as an `AsyncIterable<Buffer>`. This is the form that `pipeline` takes as a transform, and Node.js makes a `Transform` of it with `Duplex.from`. It is Toxiproxy's `Pipe(stub)` in the iterators of JavaScript.
2. `link` gives a toxic what it cannot do with the chunks alone: `clock`, the clock of the proxy; `reset()`, which ends both sockets of the connection with a TCP reset (`socket.resetAndDestroy()`, [docs](https://nodejs.org/api/net.html#socketresetanddestroy)); and `close()`, which destroys both sockets. Toxiproxy's stub has `Close()`.
3. When the input of `pipe` ends, its end goes to the other side after the chunks that the toxic gave, so a toxic that holds a chunk also holds the end. When the input throws, a toxic that does not catch the error ends the connection.
4. `proxy.add(toxic)` puts the toxic on its stream of each open connection and of each later one, and gives a `Disposable`. Its `[Symbol.dispose]()` takes the toxic off each connection. Toxics of one stream act in the order of their adds, as Toxiproxy's chain.
5. A removal stops the toxic at once: what it holds goes on, with no more delay, as Toxiproxy's latency writes its held chunk at `Interrupt`; what it dropped stays dropped. Each later chunk passes the place of the toxic with no change.
6. The package exports its six toxics ([ADR 0005](./0005-the-toxics-are-latency-timeout-reset-peer-and-slicer-after-toxiproxy-and-stall-after-and-vanish-are-our-own.md)), and a host can write its own `Toxic`.

## Considered Options

- **A `Transform` object for each toxic.** One `Transform` is one stream of one connection, so a toxic that acts on ten connections would be ten objects that the caller cannot see. The toxic is a strategy, and the proxy makes the stage of each connection from it.
- **A name for each toxic, as Toxiproxy's HTTP API.** The API is HTTP, so it needs a key. In the process a `Disposable` is the key, and `using` removes the toxic at the end of the scope.
- **Toxics for new connections only.** mutex partitions a connection that is open, and elt stalls one.
- **A toxic that is a strategy over the chunks of one stream, added and removed on each connection.** This option was selected.

## Consequences

- A partition of both directions is two toxics, as in Toxiproxy: `proxy.add(new Timeout({ stream: 'upstream', timeout: 0 }))` and the same for `downstream`.
- The proxy changes the stages of a connection that is open. The build proves it with a test that adds and removes a toxic while bytes flow.
- `Disposable`, not `AsyncDisposable`: a removal does not wait for each connection, as Toxiproxy's `chainRemoveToxic` does (`wg.Wait()`). A chunk that is in a stage at the removal can still reach the other side after `[Symbol.dispose]()` returns.
