# A will-sleep waits for the promises given to waitUntil

Status: Accepted 2026-12-18 (context-compiler #9177).

Decision-makers: the zukhruf session of 2026-12-18 (powerd paper), from the leaders' interfaces for work before a suspend.

Before a sleep, powerd waits for each IOPMConnection client to acknowledge the event, up to 28 seconds (`kPMConnectionNotifyTimeoutDefault`, `PMConnection.m:133`); the older kernel path waits up to 30 seconds (`kWillSleepMaxTimeReq`, xnu `IOServicePM.cpp:185-195`). A program uses that time to stop its work cleanly: abort its requests, write its records as cancelled, close its database sessions. The package must say when the program is ready, and the program may have several independent parts that each have work in flight.

The leaders give the same shape for this:

- Service Workers: `ExtendableEvent.waitUntil(promise)`. The browser keeps the worker alive until each promise settles. A call after the dispatch throws `InvalidStateError`.
- WinRT: `SuspendingEventArgs.SuspendingOperation.GetDeferral()` returns a deferral that the app completes; `Deadline` gives the time limit.
- Electron and Chromium give no way to delay a suspend: Chromium allows the sleep at once (`power_monitor_device_source_mac.mm:114-129`). `@oomol-lab/mac-power-monitor` does the same.

## Decision

The `willSleep` event gives a `WillSleepEvent` with `waitUntil(work)`. Each listener may call it while the event is dispatched, with any number of promises. After the listeners return, the package waits for every promise to settle, fulfilled or rejected, and then writes the acknowledgement to the helper. A call after the dispatch throws a `DOMException` named `InvalidStateError`. With no promise, the acknowledgement goes at once.

The package keeps no timer: powerd ends the wait at its own limit, and a late acknowledgement is harmless. Thus the package needs no clock as an input (root [ADR 0004](../../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md) applies to a library that waits on time; this one waits on promises).

## Considered Options

- **Acknowledge at once, as Chromium.** The work freezes in the middle, which is the defect of #9177.
- **A deferral object with `complete()`, as WinRT.** One forgotten `complete()` holds the sleep until powerd's limit; a promise settles by itself when the work ends.
- **A return value of the listener.** EventEmitter ignores return values, and several listeners would need a combining rule.
- **`waitUntil(promise)`, as `ExtendableEvent`.** This option was selected.

## Consequences

- A rejected promise counts as settled: the sleep comes anyway, so the package does not report the rejection. The program handles its own errors.
- The program cannot extend the time past powerd's limit, and cannot cancel a sleep. IOPMConnection gives neither.

## Confirmation

- `src/power-monitor.test.ts`, "a will-sleep is acknowledged only when every promise given to waitUntil has settled": the fake reports the acknowledgement only after the second promise rejects.
- powerd waits for the acknowledgement: it logged `zukhruf-power-events is slow(3024 ms)` and `slow(3088 ms)` for a 3 s delay, and `slow(2046 ms)` for the recipe's 2 s cleanup promise (Mac mini, macOS 27.2.1, 2026-12-18).
- The bound is powerd's: with a promise that never settles, powerd logged `zukhruf-power-events timed out(28004 ms)` and slept 28 s after the will-sleep (15:53:06 to 15:53:34), with no timer in the package.
