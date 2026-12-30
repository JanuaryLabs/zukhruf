# The container of a lease stops with SIGKILL

Status: Accepted 2026-12-22 (backlog #6210).

Decision-makers: the session of 2026-12-22, from the measurement below and [testing ADR 0034](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0034-a-reaper-stops-with-sigkill-the-signal-that-already-ended-it-at-each-stop.md), which decided the same for the reaper.

The first process of a lease is `sh`, which has no handler for SIGTERM. The kernel does not give SIGTERM to a first process with no handler. So a stop of the engine waits its 10 s for each lease and then sends SIGKILL.

## Decision

The container of a lease has `StopSignal: 'SIGKILL'`. It holds no data, so it has nothing to finish.

## Considered Options

- **A trap for SIGTERM in the script.** More script, for the same end.
- **An init process (`Init: true`).** One more process in each lease.

## Confirmation

`container.stop()` on devbox, 2026-12-22, once each: 10,104 ms as the copies are today, 100 ms with the stop signal SIGKILL.
