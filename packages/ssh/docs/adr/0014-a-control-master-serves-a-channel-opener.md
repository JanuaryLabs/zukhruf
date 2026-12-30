# A control master serves a channel opener

Superseded in part on 2026-12-06 (#7229, c187492e) for its consumer: `@zukhruf/testing` has no global setup and no `src/scripts/run-connection.ts` any more. Each test process is a run of its own ([testing ADR 0048](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0048-a-test-process-that-no-global-setup-started-is-a-run-of-its-own-and-holds-its-own-reaper.md)) and, on an SSH engine, holds its own SSH connection, which joins no control master ([testing ADR 0050](https://github.com/ezzabuzaid/testrig/blob/main/packages/containers/docs/adr/0050-a-test-process-holds-one-client-of-each-engine-and-on-an-ssh-engine-its-own-ssh-connection-which-joins-no-control-master.md)). The lines below that describe testing's global setup and its forwarder are history.

Superseded in part on 2026-12-04 (#7229) for the bound of the opens of a shared connection. `share()` builds its master itself, so no host can pass it an opener: each connection of `share()` has at most 32 channel opens in flight, also for the processes that its master serves ([ADR 0015](./0015-a-shared-connection-has-at-most-32-channel-opens-in-flight-and-a-permit-ends-with-its-open.md)). `ControlMaster.listen` still serves the opener of the host, and still has no option for a bound.

Status: Accepted 2026-12-02 (backlog #6938).

Decision-makers: Ezz decided on 2026-12-02 that `ControlMaster.listen` takes an interface of the two calls that open a channel, in place of the class `Client`.

`ControlMaster.listen(client, path)` took the class `Client` ([ADR 0012](./0012-a-control-master-serves-the-channels-of-one-connection-to-other-processes.md)). `Client` has `#private` fields, so TypeScript compares it by name: only a `Client` could be passed, and no object that wraps one. The master calls only two methods of it, `dial(network, address)` and `newSession()`.

`@zukhruf/testing` forwards the Docker socket of a run through the master of its run (`src/scripts/run-connection.ts`). On a Tailscale SSH host, each channel open goes through one monitor process that opens them one at a time, and a burst of 800 opens breaks the connection after about 30 s (backlog #6938). The forwarder bounds the dials in flight with a `SemaphoreSlim` of `@zukhruf/async`. The database TCP forwards go through the master, so they must share that bound, and the master must dial through the bounded wrapper, not through the `Client`.

## Decision

`@zukhruf/ssh/control` exports the interface `ChannelOpener`, with the two calls of `Client` that open a channel:

```ts
export interface ChannelOpener {
  dial(network: 'tcp' | 'unix', address: string): Promise<Duplex>;
  newSession(): Session;
}
```

`ControlMaster.listen(client: ChannelOpener, path)` serves the channels of any `ChannelOpener`. A `Client` is one, so no caller changes. `SharedConnection` extends `ChannelOpener`: it is the same pair, now written once.

The interface has no `signal` option on `dial`. The master never passes one, and a `SharedConnection` and a `ControlClient` have none.

## Considered Options

- **Keep `Client`.** A host cannot bound the opens of the master, so the database forwards of a run would open channels with no cap beside the capped Docker forwards.
- **A `maxConcurrentOpens` option on the master.** The bound is a fact of the host's server (Tailscale SSH's monitor), not of a master. It fails the zero-consumer test: the package would not need it if `@zukhruf/testing` did not exist. The host composes the bound with the package's API instead.

## Consequences

- A host can pass a wrapper that bounds, counts, logs or refuses the opens of a client. The master sends a refusal of the wrapper to the control client as it sends one of the server: an `OpenChannelError` keeps its reason and description, and another error keeps its message and code.
- The interface follows Go's `golang.org/x/net/proxy.Dialer`, which `*ssh.Client` satisfies and which each consumer takes in place of the concrete client.

## Confirmation

`packages/ssh/src/control.test.ts`: "a master over a host's channel opener that wraps a client serves a control client's dial through that opener" and "a master over a channel opener whose dial refuses gives a control client that refusal as its OpenChannelError".
