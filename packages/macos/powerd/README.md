# @zukhruf/powerd

> **Built and proven on a Mac.** The design was ruled on by Ezz on 2026-12-18 (name, IOPMConnection, the release job of ADR 0005). Each fact of this page is proven by the tests in `src/` or by the live runs on a Mac mini with macOS 27.2.1 that the ADRs cite. The `release-darwin` job of the Release workflow builds the helper on a Mac and publishes the package, because the Linux release cannot build it.

Tell a Node.js program the power state of macOS, and tell it when the state changes. macOS keeps the state in **powerd**, its power daemon: whether the system is in a **full wake** (the display is on, and a user can be there), in a **dark wake** (the CPU runs for a few seconds of maintenance, with the display off, and the system sleeps again), or about to **sleep**; which **power source** feeds the Mac (AC, battery or a UPS); and the **thermal state**. A program that does work in the background needs these facts: work that starts in a dark wake freezes when the system sleeps again seconds later, and work that is in flight at a sleep must finish or stop first.

The package starts a small helper executable that listens to powerd and writes each change as a line ([ADR 0003](./docs/adr/0003-a-helper-process-pushes-the-events-as-json-lines.md)). Nothing polls: each change comes from macOS when it happens. Before a sleep, macOS waits for the program: the package acknowledges the sleep to powerd only after the work that the program names has settled, and powerd waits at most 28 seconds ([ADR 0004](./docs/adr/0004-a-will-sleep-waits-for-the-promises-given-to-waituntil.md)).

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/powerd
```

```ts
import { fileURLToPath } from 'node:url';

import { PowerHelper } from '@zukhruf/powerd';

const helper = new PowerHelper(
  fileURLToPath(import.meta.resolve('@zukhruf/powerd/helper')),
);
await using power = await helper.start({ signal });

if (power.state.system === 'fullWake') startWork();
power.on('willSleep', (sleep) => sleep.waitUntil(stopWork()));
power.on('change', ({ current }) => {
  if (current.system === 'fullWake') startWork();
});
```

## Read the power state now

`start()` resolves when the helper has read the state from macOS, so `power.state` always holds a state. The state is a plain value with three facts:

| Field     | Values                                   | From macOS                                                                                               |
| --------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `system`  | `fullWake`, `darkWake`, `sleep`          | `IOPMConnectionGetSystemCapabilities()`, read as `IOPMIsAUserWake`, `IOPMIsADarkWake` and `IOPMIsASleep` |
| `source`  | `ac`, `battery`, `ups`                   | `IOPSGetProvidingPowerSourceType()`: `"AC Power"`, `"Battery Power"`, `"UPS Power"`                      |
| `thermal` | `nominal`, `fair`, `serious`, `critical` | `ProcessInfo.thermalState` of Foundation                                                                 |

`system` is `sleep` from a `willSleep` event until the next wake. A program sees it only in that short time, before macOS stops its process.

```ts
const { system, source, thermal } = power.state; // 'darkWake', 'ac', 'nominal'
```

## Stop work before the system sleeps

Before each sleep, from a full wake or from a dark wake, the monitor emits `willSleep`. Give each promise of work that must settle first to `waitUntil()`. The package tells powerd that the program is ready when all of them have settled, fulfilled or rejected. A listener that gives no promise lets the sleep go on at once.

```ts
power.on('willSleep', (sleep) => {
  controller.abort(new Error('The system sleeps'));
  sleep.waitUntil(passes.settled());
});
```

- **The time is bounded by macOS, not by the package.** powerd waits at most 28 seconds for each client (`kPMConnectionNotifyTimeoutDefault`), then it sleeps anyway ([ADR 0004](./docs/adr/0004-a-will-sleep-waits-for-the-promises-given-to-waituntil.md)).
- **Call `waitUntil()` while the event is dispatched**, as `ExtendableEvent.waitUntil()` of the web asks. A call after the listeners have returned throws a `DOMException` named `InvalidStateError`.
- **A dark wake that sleeps again gives a `willSleep` too.** The public `IORegisterForSystemPower` gives no message there, and that is the case where background work froze ([ADR 0002](./docs/adr/0002-the-system-power-state-comes-from-iopmconnection.md)).

## React to a change of the state

The monitor emits `change` after each change of `state`, with the state before and after it. A change of the system, of the source and of the thermal state each give one event.

```ts
power.on('change', ({ previous, current }) => {
  if (previous.system !== 'fullWake' && current.system === 'fullWake') resume();
  if (current.source === 'battery') slowDown();
});
```

When the system goes to sleep, `willSleep` comes first, then `change`.

## Run the helper from an app bundle

The package ships the helper at `@zukhruf/powerd/helper`: an arm64 executable for the newest macOS, signed ad hoc. Its name is `zukhruf-power-events`, distinct from Apple's `powerd`, because macOS keeps some caches for each executable name. An app that bundles Node, such as a Node single executable application inside a `.app`, copies the helper to `Contents/Helpers`, signs it with its own Developer ID, and gives that path to `PowerHelper`. The helper needs no entitlement and no privacy grant ([ADR 0003](./docs/adr/0003-a-helper-process-pushes-the-events-as-json-lines.md)).

```sh
cp node_modules/@zukhruf/powerd/dist/helper/zukhruf-power-events "My App.app/Contents/Helpers/"
codesign --force --options runtime --sign "Developer ID Application: …" "My App.app/Contents/Helpers/zukhruf-power-events"
```

```ts
const helper = new PowerHelper(
  join(dirname(process.execPath), '../Helpers/zukhruf-power-events'),
);
```

## Test a program that uses the monitor

A test cannot make a Mac sleep or dark-wake on demand. `@zukhruf/powerd/testing` exports `FakePowerHelper`: a real executable that stands in for the helper and writes the events that the test scripts. The program under test starts it with `PowerHelper` as it starts the real one, so the process start, the line protocol and the acknowledgement run for real ([ADR 0006](./docs/adr/0006-a-fake-helper-under-testing-stands-in-where-macos-cannot-sleep-on-demand.md)).

```ts
import { TemporaryFiles } from '@zukhruf/fs';
import { FakePowerHelper } from '@zukhruf/powerd/testing';

await using folder = await new TemporaryFiles().directory('powerd-');
await using fake = new FakePowerHelper(folder.path, {
  system: 'darkWake',
  source: 'battery',
  thermal: 'nominal',
});
await using power = await new PowerHelper(fake.path).start();
const acknowledged = fake.sleep(); // the helper writes a willSleep
// … the program under test calls waitUntil(work) …
await acknowledged; // resolves when the package acknowledged the sleep
```

## Errors

| Error             | When                                                                                                                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HelperExitError` | The helper ended: before its first state (`start()` rejects), or later (the monitor emits `error`). `end` holds its exit code or its signal, and `stderr` the last lines of its stderr. |

A helper that cannot start, such as a wrong path or a system that is not macOS, rejects `start()` with the `StartError` of `@zukhruf/process`, whose `cause` is the error of the file, such as `ENOENT`.

A listener that throws is reported as a throwing listener of any emitter is: as an uncaught exception. The monitor keeps reading, and a `willSleep` is still acknowledged when its promises settle.

## What the package does not do

- **It does not decide what to do.** When to start, stop or resume work stays in the program. The package only gives the facts.
- **It does not schedule work.** Apple's way for a launchd job to run deferrable work "only when appropriate" is an XPC activity (`xpc_activity_register`, with criteria such as `XPC_ACTIVITY_PRIORITY_MAINTENANCE` and `XPC_ACTIVITY_REQUIRE_SCREEN_SLEEP`, `xpc/activity.h`), where the system picks the time. This package is for a process that runs and must react to each change.
- **It does not keep the Mac awake.** Power assertions (`IOPMAssertionCreateWithName`, what `caffeinate` uses) are later work.
- **It does not change settings.** `pmset` changes settings as root; this package only reads.
- **It does not report lock-screen or session changes.** They are not power state. Electron reads them from distributed notifications.
- **It works only on macOS.**

## Scope

| Now (first release)                             | Later                                                                       | Never                          |
| ----------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------ |
| System power state: full wake, dark wake, sleep | Low Power Mode (`isLowPowerModeEnabled`)                                    | Changing `pmset` settings      |
| Will sleep, with a chance to settle work        | CPU speed limit (`IOPMCopyCPUPowerStatus`, Electron's `speed-limit-change`) | Lock screen and session events |
| Power source: AC, battery, UPS                  | Power assertions that keep the Mac awake                                    | Policy: what a program does    |
| Thermal state                                   | Battery level and charge, wake reason                                       | Other systems than macOS       |

## Who uses it

| Consumer                                      | How                                                                                                | Record                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------- |
| context-compiler's background watch           | Starts no pass in a dark wake, stops its passes on `willSleep`, resumes on a change to `fullWake`. | context-compiler #9177 |
| agent-plugin's automations (`automations.ts`) | Reads `state.source` in place of `pmset -g batt` (`#onBattery`).                                   | agent-plugin #9206     |

## The same concepts in other systems

| Concept            | Other systems                                                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Monitor            | Electron `powerMonitor`; Chromium `base::PowerMonitor` (`power_observer.h`); .NET `SystemEvents.PowerModeChanged`; WinRT `PowerManager`; Apple `IOPMConnection` (`IOPMLibPrivate.h`)                               |
| Will sleep         | Electron `suspend`; Chromium `OnSuspend`; .NET `PowerModes.Suspend`; Apple `kIOMessageSystemWillSleep`, `NSWorkspace.willSleepNotification`                                                                        |
| Bounded chance     | Service Worker `ExtendableEvent.waitUntil()`; WinRT `SuspendingOperation.GetDeferral()` and `Deadline`; Apple `IOAllowPowerChange`, `IOPMConnectionAcknowledgeEvent`                                               |
| Dark and full wake | Apple `IOPMIsADarkWake`, `IOPMIsAUserWake`, the strings `DarkWake` and `FullWake` of `pmset -g log`; xai grok-build `PowerState::{FullWake, DarkWake}`. Electron and Chromium do not tell them apart.              |
| Power source       | Electron `on-ac`, `on-battery`, `isOnBatteryPower()`; Chromium `BatteryPowerStatus`; WinRT `PowerSupplyStatus`; Apple `IOPSGetProvidingPowerSourceType`                                                            |
| Thermal state      | Electron `thermal-state-change`, `getCurrentThermalState()`; Chromium `DeviceThermalState`; W3C Compute Pressure `PressureState`; Apple `ProcessInfo.ThermalState` (all four use nominal, fair, serious, critical) |

## Why no npm package was used

The npm survey of 2026-12-18 searched 23 terms and stdlib-js. No package gives plain Node push events for the five facts.

| Package                                       | Last release, downloads a week | Why it fails                                                                                                                                                                                                                                     |
| --------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@oomol-lab/mac-power-monitor`                | 2023-10-25, 11                 | Acknowledges the sleep before JavaScript runs (`macos_notification.c:45`), so no work can settle first; its "will wake" is `kIOMessageSystemWillPowerOn`, which does not tell dark from full; no source, thermal or state query; a `.node` addon |
| `apple-system-listener`                       | 2017, 39                       | An x86_64 Swift 2 binary on NSWorkspace: no dark wake, no source, no thermal                                                                                                                                                                     |
| `systeminformation`                           | 32.6M                          | Polls `ioreg` and `pmset -g batt` on a timer; no sleep events                                                                                                                                                                                    |
| `plugwatch`, `wake-event`                     | 11, 7552                       | Poll `pmset -g batt` every 60 s; find a wake from a gap in a 5-second timer                                                                                                                                                                      |
| `@vulpi-apps/plugin-power`, `@flighthq/power` | 2989, 4926                     | Clients of their own runtimes (Vulpi IPC, Electron and web hosts): they do nothing in plain Node                                                                                                                                                 |

No `node:` module exports a power, sleep, wake, thermal or battery API (Node 26 on Linux and macOS). `node:ffi` cannot take the notifications: a callback "must be invoked on the same system thread where [it was] created", and IOKit calls back on its own run loop or queue ([ADR 0003](./docs/adr/0003-a-helper-process-pushes-the-events-as-json-lines.md)).

## API

```ts
export type SystemPowerState = 'fullWake' | 'darkWake' | 'sleep';
export type PowerSource = 'ac' | 'battery' | 'ups';
export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical';

export interface PowerState {
  readonly system: SystemPowerState;
  readonly source: PowerSource;
  readonly thermal: ThermalState;
}

export interface PowerStateChange {
  readonly previous: PowerState;
  readonly current: PowerState;
}

/** The system will sleep. Give waitUntil the work that must settle first. */
export declare class WillSleepEvent {
  readonly from: 'fullWake' | 'darkWake';
  waitUntil(work: PromiseLike<unknown>): void;
}

export interface PowerMonitorEvents {
  willSleep: [sleep: WillSleepEvent];
  change: [change: PowerStateChange];
  error: [error: HelperExitError];
}

/** The helper executable at a path. start() runs one helper for one monitor. */
export declare class PowerHelper {
  readonly path: string;
  constructor(path: string);
  start(options?: { readonly signal?: AbortSignal }): Promise<PowerMonitor>;
}

/** A running helper and the state that it last wrote. */
export declare class PowerMonitor
  extends EventEmitter<PowerMonitorEvents>
  implements AsyncDisposable
{
  readonly state: PowerState;
  [Symbol.asyncDispose](): Promise<void>;
}

export declare class HelperExitError extends Error {
  /** { exitCode } or { signal }: End of @zukhruf/process. */
  readonly end: End;
  readonly stderr: string;
}
```

```ts
// @zukhruf/powerd/testing
export type {
  PowerSource,
  PowerState,
  SystemPowerState,
  ThermalState,
} from '@zukhruf/powerd';

export declare class FakePowerHelper implements AsyncDisposable {
  readonly path: string;
  /** Writes the stand-in into folder; it starts with state. */
  constructor(folder: string, state: PowerState);
  change(state: PowerState): Promise<void>; // the helper writes a change
  sleep(): Promise<void>; // writes willSleep; resolves on the acknowledgement
  exit(code: number, stderr?: string): Promise<void>;
  exited(): Promise<void>; // resolves when the running stand-in has ended
  [Symbol.asyncDispose](): Promise<void>;
}
```

### Each call and what it does

| Call                                 | What happens underneath                                                                                                                                                                                                     |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `helper.start({ signal })`           | Starts the helper through `Command` of `@zukhruf/process`, with no shell and an empty environment, and waits for its first line, the state. The signal ends the helper.                                                     |
| `power.state`                        | The last state that the helper wrote. No call to macOS.                                                                                                                                                                     |
| `willSleep`                          | The helper got an IOPMConnection event with no CPU capability and wrote it. The package writes the acknowledgement back when every `waitUntil` promise has settled; the helper then calls `IOPMConnectionAcknowledgeEvent`. |
| `change`                             | The helper wrote a new state: an IOPMConnection event, a power source notification (`IOPSCreateLimitedPowerNotification`) or `thermalStateDidChangeNotification`.                                                           |
| `await power[Symbol.asyncDispose]()` | Closes the helper's input. The helper ends its IOPMConnection and exits.                                                                                                                                                    |

## Documentation

**Recipes**

- [Stop work before the system sleeps](./docs/recipes/stop-work-before-the-system-sleeps.md)

**Decisions**

- [ADR 0001](./docs/adr/0001-the-package-is-named-after-powerd-and-uses-apples-words.md): the package is named after powerd and uses Apple's words.
- [ADR 0002](./docs/adr/0002-the-system-power-state-comes-from-iopmconnection.md): the system power state comes from IOPMConnection.
- [ADR 0003](./docs/adr/0003-a-helper-process-pushes-the-events-as-json-lines.md): a helper process pushes the events as JSON lines.
- [ADR 0004](./docs/adr/0004-a-will-sleep-waits-for-the-promises-given-to-waituntil.md): a will-sleep waits for the promises given to waitUntil.
- [ADR 0005](./docs/adr/0005-the-helper-is-built-on-a-mac-outside-build-and-a-macos-job-publishes-the-package.md): the helper is built on a Mac outside build, and a macOS job publishes the package.
- [ADR 0006](./docs/adr/0006-a-fake-helper-under-testing-stands-in-where-macos-cannot-sleep-on-demand.md): a fake helper under testing stands in where macOS cannot sleep on demand.

## Development

The helper is Swift in `src/helper/`. Its `helper` target runs `xcrun swiftc` for arm64 and macOS 27, writes `dist/helper/zukhruf-power-events`, and works only on macOS; `build` compiles the TypeScript and runs on any system. `test` depends on `helper`, so the tests run on the darwin job of CI, on the `xcode-27` runner ([root ADR 0005](../../../docs/adr/0005-a-project-that-needs-macos-runs-its-targets-on-a-macos-runner.md)). The project's tag `release:darwin` makes the `release-darwin` job of the Release workflow publish it ([ADR 0005](./docs/adr/0005-the-helper-is-built-on-a-mac-outside-build-and-a-macos-job-publishes-the-package.md)).

On Linux, the tests that drive `FakePowerHelper` run with `npx nx run powerd:test --excludeTaskDependencies -- src/power-monitor.test.ts src/exports.test.ts` (build powerd first); `src/helper.test.ts` needs the helper and a Mac.
