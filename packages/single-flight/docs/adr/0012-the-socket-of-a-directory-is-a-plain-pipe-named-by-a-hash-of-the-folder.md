# The socket of a directory is a plain pipe named by a hash of the folder

Status: Accepted 2026-12-07 (backlog #7552).

Decision-makers: Ezz gave the go to break the wire ("break things. it is fine"). The decision is the one of [mutex ADR 0046](../../../mutex/docs/adr/0046-the-socket-of-a-directory-is-a-plain-pipe-named-by-a-hash-of-the-folder.md), which gives the problem, the leaders and the options.

`SingleFlight` listened on the rooted name `<directory>/flight.sock` of `@zukhruf/pipes`. A directory longer than 91 bytes on macOS, or 95 bytes on Linux, made `new SingleFlight` throw a `RangeError`. The electing client of this package is a copy of the mutex code ([ADR 0006](./0006-the-election-and-the-connection-are-a-copy-of-the-mutex-code.md)), so this package follows the mutex.

## Decision

The constructor of `SingleFlight` (since [ADR 0013](./0013-a-single-flight-takes-a-flight-store.md), of `SocketStore`) makes the directory with `mkdirSync(directory, { recursive: true })`. The endpoint of the flight server is then:

```ts
new PipeEndpoint(hash('sha256', realpathSync.native(directory)).slice(0, 32), {
  prefix: 'zukhruf-single-flight',
});
```

The socket is `/tmp/zukhruf-single-flight-<uid>/<hash>` on macOS and Linux, and `\\.\pipe\zukhruf-single-flight-<hash>` on Windows. `flight.lock`, `flight.lock.leader`, `flight.epoch` and the folder `execution-locks` stay in the directory.

What differs from the mutex:

- The prefix is `zukhruf-single-flight`, not `zukhruf-mutex`. Thus a single flight and a socket lock store on one directory still do not meet.
- The election and the key locks also make the directory, but later: the election when it campaigns, and the key locks before each lock. The real path needs the directory when the endpoint is made, so the constructor makes it first, as the mutex does.

## Consequences

- A directory of any length works.
- Processes of a published version and of this version do not meet in one directory: they listen on two addresses.
- The processes of a group must run as one user.
- On Windows, the name is a hash of the real path of the directory, not of the lowercased socket path. Windows is not proven (#4340).

## Confirmation

- `src/single-flight.test.ts`: two single flights on a directory of 200 bytes that does not exist yet share one flight. A single flight on a symlink to a directory joins the flight that a single flight on that directory leads.
- `src/flight-protocol.test.ts`: a coordinator that runs as on Windows listens on `\\.\pipe\zukhruf-single-flight-<hash>`.
- `src/testing/directory-socket.ts` spells out the address for the stand-in coordinators and peers of the tests.
