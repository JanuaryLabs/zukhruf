# A fake helper under testing stands in where macOS cannot sleep on demand

Status: Accepted 2026-12-18 (context-compiler #9177).

Decision-makers: the zukhruf session of 2026-12-18 (powerd paper), from elt's `StubEventKitHelper` and the write-test rules.

A test takes the real path where the environment can produce the case (root ADR 0005). The real helper can show the state of a running Mac: a full wake, the power source of a CI runner, the nominal thermal state, its start and its exit. A test cannot make a Mac sleep, dark-wake or change its power source on demand: `pmset sleepnow` stops the test process with the rest of the system, and a hosted runner gives no battery.

elt's `@eltjs/sdk-apple-eventkit` meets the same gap with `StubEventKitHelper` under `./testing`: a real executable that stands in for the helper where EventKit cannot produce the case, so the program's process start, line parsing and error mapping run for real.

## Decision

`@zukhruf/powerd/testing` exports `FakePowerHelper`. Its constructor writes an executable Node script into a folder that the test gives, with a first state. The test gives `fake.path` to `PowerHelper`. The fake speaks the line protocol of ADR 0003 and takes its orders from the test over a Unix socket in the same folder: `change(state)` writes a change, `sleep()` writes a `willSleep` and resolves when the package acknowledges it, `exit(code, stderr)` ends the fake. `[Symbol.asyncDispose]` closes the socket.

The package's own tests use the real helper for each case that a running Mac gives, and the fake for sleep, dark wake, source and thermal changes, and helper failures.

## Considered Options

- **A test seam in `PowerMonitor`**, such as an injected line source. The process start and the protocol would not run, and the seam would be public API for tests only.
- **A fake that reads a script of events from a file at start.** A test could not order an event after its own step, such as after the program started work.
- **An executable stand-in with orders over a socket.** This option was selected.

## Consequences

- The fake proves the package and the program against the protocol, not against macOS. The live proof of the real helper across a sleep is in [ADR 0002](./0002-the-system-power-state-comes-from-iopmconnection.md).
- The fake starts with the absolute path of the test's own Node in its `#!` line, as elt's stub does (`stub-eventkit-helper.ts:127`), so it needs no `PATH`: `PowerHelper` starts the helper with an empty environment.
- The fake lives in the flat file `src/testing.ts`, which the build compiles, as `@zukhruf/git-hooks` does with its `./testing`; the folder `src/testing/` is left out of the build in many packages.

## Confirmation

- `src/power-monitor.test.ts` drives 13 cases through the fake and passes on Linux (`npx nx run powerd:test --excludeTaskDependencies`), and `src/exports.test.ts` imports `@zukhruf/powerd/testing` by its published name in a Node process of its own.
- elt `packages/sdks/apple/eventkit/src/testing/stub-eventkit-helper.ts`, the class comment: "A real executable that stands in for the eventkit helper where EventKit cannot produce the case".
