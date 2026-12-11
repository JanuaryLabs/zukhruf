# A clock that has attach waits for the work it cannot see

Status: Accepted 2026-12-11 (backlog #7148, step T2). Built 2026-12-11 in `src/clock.ts`. It supersedes the option "`AttachableClock` in `@zukhruf/async`" that [sqlite-notify ADR 0013](../../../sqlite/notify/docs/adr/0013-a-clock-that-has-attach-waits-for-the-thread.md) turned down.

Decision-makers: Ezz, in the rulings of #7148 on 2026-12-11 at about 19:05Z ("AttachableClock moves to @zukhruf/async"); the zukhruf session that built T2, for the type of the narrowing.

`AttachableClock` and `isAttachable` lived in `@zukhruf/sqlite-notify/thread`, and the queue had its own guard, `Activity.isAttachable`, over pg-boss's types: strike 2 of the same knowledge, backlog #6545. sqlite-notify ADR 0013 kept the type out of this package because none of its waits needed it. That changed with testing ADR 0056: `TestClock` of `@zukhruf/testing/clock` is an attachable clock, and a test clock is no fact of a notifications thread. An attachable clock is a fact about clocks: a clock that a test moves by hand cannot see real-time work, and the work tells it through `idle()`. pg-boss puts it beside its `Clock` (types.d.ts:516-527), so this package puts it beside `Clock` and `WallClock`.

## Decision

```ts
interface AttachableClock extends Clock {
  attach(target: { idle?: () => Promise<boolean> }): Promise<AsyncDisposable>;
}

function isAttachable<C extends object>(
  clock: C,
): clock is C & Pick<AttachableClock, 'attach'>;
```

- The type is pg-boss's `AttachableClock` without the `db` and `schema` of its Postgres clock table.
- `isAttachable` asks what pg-boss's own `isAttachable` asks (clock.js:10-12): does the clock have a function `attach`. pg-boss's root does not export it.
- The narrowing keeps the clock's own type. A `Clock` of this package narrows to an `AttachableClock`. `@zukhruf/sqlite-queue` takes pg-boss's `Clock`, whose `attach` must give `db` and `schema` to pg-boss's `TestClock`; it types its clock `Clock | AttachableClock` of pg-boss, and the guard narrows that union to pg-boss's `AttachableClock`. One guard serves both clock shapes.
- `@zukhruf/sqlite-notify/thread` no longer exports either name, and `Activity.isAttachable` is deleted. No alias stays.

## Considered Options

- **`isAttachable(clock: Clock): clock is AttachableClock`, as pg-boss declares its own.** pg-boss's `Clock` has `now()` and no `performance`, so the queue could not call it, and would keep a guard of its own: the copy this decision removes.
- **Keep the type in sqlite-notify.** `TestClock` of `@zukhruf/testing` would import a test clock's type from a notifications package.

## Consequences

- `@zukhruf/sqlite-notify`, `@zukhruf/sqlite-queue` and `@zukhruf/pool` import both names from this package. Backlog #6545 (strike 2 of `isAttachable`) has no copy left.
- `HostClock` of the queue's thread and the queue's parity tests keep pg-boss's `AttachableClock`: they hand the clock to pg-boss's engine, which passes `db` and `schema`.

## Confirmation

- `src/clock.test.ts`: a clock with `attach` is attachable; one without it, or whose `attach` is no function, is not.
- The thread tests of `@zukhruf/sqlite-notify`, the tests of `@zukhruf/sqlite-queue` (with `src/thread/` and `src/parity/timekeeper.test.ts`) and the store tests of `@zukhruf/pool` pass on the moved guard.
