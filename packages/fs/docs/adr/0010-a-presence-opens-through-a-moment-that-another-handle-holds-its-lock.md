# A presence opens through a moment that another handle holds its lock

Tests changed on 2026-12-29 (#11961): the test file of the take in mutex is deleted too. `src/presence.test.ts` stays.

Superseded in part on 2026-12-25 (#10554) for the check that refuses an open, and for the error. `tryLock()` waits now for a `check` to end, so a check refuses `Presence.open` only when its read stays open ([ADR 0022](./0022-the-reserved-lock-elects-one-of-the-handles-that-try-a-file-lock-at-one-instant.md)). The error says "is free, but another process kept a read of its file open for 1 second, so it cannot be opened". The wait for a deleter stays.

Status: Accepted 2026-11-30 (backlog #6437).

Amended on 2026-12-23 (#9684) by [ADR 0019](./0019-a-presence-group-is-a-folder-with-a-presence-for-each-member.md): sqlite-notify, pool, the session directory of the mutex and the leases of git-hooks join a `PresenceGroup`, whose `join` calls `Presence.open`. So the two places below that still opened with `tryOpen` are gone, and so are the two test files of the takes in sqlite-notify and pool. `src/presence-group.test.ts` and `src/presence.test.ts` hold their claims.

Decision-makers: the owner, on the split of where the wait lives, with the words "Add Presence.open" (AskUserQuestion on #6437: "#6437's wait is a 3rd place (fs, notify, pool). Add Presence.open(path, { clock }) to @zukhruf/fs?"); the zukhruf agents of #6437, from the diagnosis and the tests below.

`Presence.tryOpen` opens the file, creating it when it is absent, and then takes its lock ([ADR 0007](./0007-a-presence-is-a-file-lock-that-its-owner-holds-while-it-lives.md)). It returns `undefined` at once when another handle holds the lock. That handle is an owner, a deleter that holds the exclusive lock while it deletes the file, or a check that reads the file in a transaction for a moment. `tryOpen` cannot tell them apart.

The new owner of a presence takes a path that no other program knows yet, so an owner on that path is a fault. A check or a deleter is not: it found the file in the moment between its creation and its lock, which was 0.13 ms at the median and 0.47 ms at most in the #6437 diagnosis. Under load, a check landed in that moment. Three takes treated every held lock as an owner and failed: `ListenerPresence.take` of `@zukhruf/sqlite-notify`, `CallerPresence.take` of `@zukhruf/pool` (a recorded copy of it, #6125) and `CallerPresence.claim` of `@zukhruf/mutex`. `removeIfEnded` already waited a check out, for at most 1 second on the clock.

## Decision

`Presence.open(path, { clock })` opens the presence as `tryOpen` does, and tries again on `clock` while another handle holds the lock, with the patience and the backoff of `removeIfEnded` (`PATIENCE` and `PATIENCE_BACKOFF` of `src/patiently.ts`: 1 second, 5 ms doubled up to 100 ms, no jitter). It resolves the presence once it takes the lock. After the patience, it resolves `undefined` while `Presence.check` answers `'present'`: an owner holds the file. Otherwise it rejects, as `removeIfEnded` does, with "is free, but other processes checked it without a pause for 1 second, so it cannot be opened".

`tryOpen` stays as it is, for a caller that must not wait. The three takes call `open` with the clock that their owner already holds, and each keeps its own error for an owner.

## Considered Options

- **An open that no reader sees unlocked.** FreeBSD `pidfile_open(3)` was the reference. The portable form with a SQLite file lock locks a draft, then renames it to the path. Whether Windows renames a file that a handle holds open with its lock is unknown, so this was rejected for now ("atomic create in @zukhruf/fs (rename; Windows unknown)", #6437).
- **Each take waits on its own.** v1 of #6437 copied the wait into `ListenerPresence.take` (#6649). The same wait in pool and mutex made it the third place, which the Rule of Three extracts.
- **Change `tryOpen` to wait.** `tryOpen` is synchronous, and callers such as the lease of `@zukhruf/git-hooks` call it in a synchronous function.

## Consequences

- A take fails only for an owner, or when checks never pause for 1 second. A take that meets an owner now fails after 1 second, not at once.
- `CallerPresence.claim` of `@zukhruf/mutex` is now asynchronous, and its four callers await it.
- `SessionDirectory.#takePresence` in `@zukhruf/mutex` (`src/lock-stores/socket/session-directory.ts`) and `leaseInstall` of `@zukhruf/git-hooks` (`src/snapshot/installs.ts`) still open a new presence with `tryOpen`. The first waits on its own loop, the second does not wait.

## Confirmation

- `src/presence.test.ts`: `open` gets the presence after a check and after a deleter that hold the file for 100 ms (one test each, `test.each`); resolves `undefined` after 1 second, and not before, while an owner in another process holds the file; rejects after 1 second, and not before, while another process checks it without a pause. Both timed tests run on a fake clock. All four failed on a stub that returned `tryOpen`, and pass on `open`.
- The takes: `src/listener-presence.test.ts` of sqlite-notify, `src/caller-presence.test.ts` of pool and `src/lock-stores/file-system/caller-presence.test.ts` of mutex. A take while a check or a deleter holds the file for 100 ms failed with "is locked already" on `tryOpen`, and passes on `open`.
- Mutations (`mutate.mjs` of the write-test skill, each in memory): no wait, a throw in place of `undefined` for an owner, `undefined` in place of the throw, a patience of 2 seconds and one of 0.5 seconds in `open`; `tryOpen` in place of `open` and no owner error in each of the three takes. All 11 were caught.
