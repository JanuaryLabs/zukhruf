# A lease never keeps its process running

Status: Proposed 2026-12-22 (backlog #8564).

Decision-makers: the session of 2026-12-22.

A lease holds a connection for as long as its process lives. In Node.js an open connection keeps the process running. `EngineLease` of `@zukhruf/testing` attaches with `ref: false`, and the claim of `@zukhruf/mutex` attaches with the default, which keeps the process running.

## Decision

1. The connection of a lease never keeps the process running. A lease says that its process lives, so it must not be the reason that it lives.
2. There is no option for the other behavior. A process with work to do runs because of that work.
3. A call that waits, such as `acquire()`, keeps the process running until it settles.

## Considered Options

- **An option `ref`, as `attach()` of `@zukhruf/docker` has.** No use needs a process that lives only because of its lease.

## Consequences

- A process that exits with a lease that it did not dispose leaves nothing: the engine removes the container.
- The move of `DockerEngineStore` to this package must check a process whose only work is a held key.
