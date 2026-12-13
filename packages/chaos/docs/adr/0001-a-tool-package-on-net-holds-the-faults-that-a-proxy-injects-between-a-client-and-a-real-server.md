# A tool package on net holds the faults that a proxy injects between a client and a real server

Amended on 2026-12-13 (#8095): the option "Toxiproxy itself" is measured, not assumed. Its binary needs no Docker, and it is not slow. The reason that holds is a fault that Toxiproxy does not have. See "Considered Options" and "Confirmation". Ezz kept the package and asked for Toxiproxy's vocabulary wherever it fits ([ADR 0005](./0005-the-toxics-are-latency-timeout-reset-peer-and-slicer-after-toxiproxy-and-stall-after-and-vanish-are-our-own.md)).

Status: Accepted 2026-11-28 (backlog #6078). Ezz approved the paper of 028f631b as written.

Decision-makers: Ezz, on 2026-11-27. The record says: "HOME: a BASE package owns the connections ... The faults (delay, partition, silence, stall after N bytes, reset) go in a separate TOOL package on top of it." The zukhruf session of backlog #6078 decided the shape from the leaders (step 1 verdict, 2026-11-27): "The fault hop is the TOOL package, Toxiproxy-shaped".

A test of a client of a database or of an SSH server must see the network fail: a slow link, a partition, a reset, a peer that stops in the middle of an answer. The tests of four repositories do it with a proxy of their own between the client and a real server. Each copy has the skeleton of `@zukhruf/net` (a server on a free port that keeps its sockets) and one fault on top:

| Copy                                                                         | Its fault                                                                                                                                                                                                                           | Its users                                                                                                    |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| mutex `src/testing/tcp-proxy.ts:15` `proxyTo`                                | `partition()`: no more bytes in either direction, no socket closes                                                                                                                                                                  | the subjects mariadb, mysql, postgres, sqlserver; a type import of `sqlserver-store.vanished-holder.test.ts` |
| testing `src/testing/slow-proxy.ts:11` `slowProxy`                           | `slowDown(ms)`: the client's bytes and its end reach the server `ms` later; a count of connections                                                                                                                                  | the database tests mariadb, mysql, postgres, sqlserver                                                       |
| mutex `sqlserver-store.vanished-holder.test.ts:47` `vanishingHop`            | `vanish()`: no more bytes, no close and no reset in either direction, as a gateway for a machine that is gone ([mutex ADR 0035](../../../mutex/docs/adr/0035-a-sql-server-key-is-a-lease-that-ends-unless-its-holder-renews-it.md)) | its own file                                                                                                 |
| elt `sql-server-request.test.ts:34`, `sql-server-source.test.ts:241` `relay` | `stallAfter(bytes)`: after `bytes` more bytes from the server, hold all that the server sends                                                                                                                                       | their own files                                                                                              |

Backlog #5655 counted the hop at four places on 2026-11-25 and proposed `TcpHop.to({ host, port })` in `@zukhruf/testing`. This decision takes that need and moves its home below `@zukhruf/testing`.

## The leaders

| Leader                                                   | Model                                                                                                                                                    |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Toxiproxy](https://github.com/Shopify/toxiproxy#toxics) | A proxy listens and forwards to an upstream. Toxics are added to a proxy and removed from it; each toxic acts on one stream, `upstream` or `downstream`. |
| [Polly Simmy](https://www.pollydocs.org/chaos/)          | Chaos strategies in a resilience pipeline of .NET: fault, latency, outcome, behavior. It acts on calls of the program, not on bytes.                     |
| Go x/net nettest                                         | A conformance test of a `net.Conn`; no faults ([docs](https://pkg.go.dev/golang.org/x/net/nettest)).                                                     |

Only Toxiproxy injects faults into the bytes of a real TCP connection. It is a server of its own, with an HTTP API; this package does the same in the process of the test.

## Decision

1. A new package of the tool layer (`std:tool`, `layer:island`) holds the proxy and its faults. Its name is `@zukhruf/chaos` ([ADR 0002](./0002-the-name-is-chaos.md)).
2. It imports `@zukhruf/net` (the server and the endpoints) and `@zukhruf/async` (the `Clock` type of root ADR 0004), and no other zukhruf package. Thus the tests of `docker`, `ssh`, `mutex`, `single-flight`, `election` and `testing` can use it. The tests of `async` cannot.
3. Its model is Toxiproxy's: a proxy, toxics, and a stream for each toxic ([ADR 0003](./0003-a-proxy-is-a-handler-that-a-server-serves-and-it-forwards-each-connection-to-its-upstream.md), [ADR 0004](./0004-a-toxic-is-a-strategy-for-one-stream-of-each-connection-and-add-gives-a-disposable.md)).
4. Silence (a server that accepts and never answers) is not a fault of this package: it is a `Server` of `@zukhruf/net` with a handler that does nothing.

## Considered Options

- **The faults in `@zukhruf/net`.** Shipped code does not inject faults, and a base package does not carry tool code. Ezz chose two packages.
- **An area of `@zukhruf/testing`**, as #5655 proposed. The tests of `docker` and `ssh` cannot import `@zukhruf/testing`, which depends on them (root ADR 0001).
- **Toxiproxy itself.** The 2026-11-28 record assumed a container and rejected it for a Docker engine in each test. Toxiproxy also ships a standalone binary, which needs no Docker. On 2026-12-13 its v2.13.0 binary was measured against this package on the same machine (medians):

  | Measure                                        | chaos                      | Toxiproxy                |
  | ---------------------------------------------- | -------------------------- | ------------------------ |
  | Start of the server                            | none (in the test process) | 3.9 ms (p95 19 ms)       |
  | Create a proxy                                 | 0.04 ms                    | 0.30 ms                  |
  | Add and remove one toxic                       | 0.003 ms                   | 0.23 ms (two HTTP calls) |
  | A 64-byte round trip (direct: 0.007)           | 0.014 ms                   | 0.019 ms                 |
  | 256 MiB from the server (direct: ~4,300 MiB/s) | ~2,100 MiB/s               | ~2,900 MiB/s             |

  Speed is no reason against it. The reason is one fault. `StallAfter` passes a count of bytes, then holds the rest and keeps the connection open, and its `reached` tells the test when. Toxiproxy's `limit_data` closes the connection at the count. Since v2.13.0 (Toxiproxy #764), `bandwidth` with a rate of 0 passes all bytes. Before that it held them, and Testcontainers' "cut connection" recipe used it so. No Toxiproxy toxic gives an event back to the test. A toxic added over HTTP lands at whatever byte is flowing, so elt's discovery tests cannot stall at an exact byte in an answer (elt `sql-server-source.test.ts:1468`). Its release-and-resume test cannot stall again an exact count of bytes later (`:2606`). Toxiproxy issue #149 ("simulate cable unplug", open since 2016) asks for a stall that keeps the connection open, and nobody built it. A toxic of our own in Toxiproxy is Go code, in a binary of our own that imports Toxiproxy and registers the toxic (its `CREATING_TOXICS.md`). `Vanish` is not a reason: Toxiproxy reaches it with `timeout` 0 and then `slow_close` ([ADR 0005](./0005-the-toxics-are-latency-timeout-reset-peer-and-slicer-after-toxiproxy-and-stall-after-and-vanish-are-our-own.md)).

- **A tool package on net.** This option was selected.

## Consequences

- The tool row of root ADR 0001 gets `chaos`.
- Backlog #5655 closes with #6078.
- The copies move: `proxyTo`, `slowProxy` and `vanishingHop` now; elt's relays after the release and the install of the package in elt ([ADR 0005](./0005-the-toxics-are-latency-timeout-reset-peer-and-slicer-after-toxiproxy-and-stall-after-and-vanish-are-our-own.md)).

## Confirmation

- The copies and their users: `~/.claude/plans/test-primitives-6078/map.txt` (2026-11-28, session f0478ea1).
- The Toxiproxy README, read on 2026-11-28.
- The measurement and the behaviour probes of 2026-12-13 (#8095). They ran on the devbox (x86_64, Node 26.14.0) against the Toxiproxy v2.13.0 linux_amd64 binary, whose checksum was checked against the release. There were two runs, and they agreed within the table's precision. The sources are Toxiproxy v2.13.0's `toxics/timeout.go`, `toxics/slow_close.go` and `link.go`, and its issues #149, #266 and #764.
