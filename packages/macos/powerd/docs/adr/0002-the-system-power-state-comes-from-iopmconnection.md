# The system power state comes from IOPMConnection

Status: Accepted 2026-12-18 (context-compiler #9177).

Decision-makers: the zukhruf session of 2026-12-18 (powerd paper), from xnu, IOKitUser and powerd source and probes on macOS 27.2.1; the maintainer chose the private interface over the public one ("Use IOPMConnection", 2026-12-18).

context-compiler's background watch starts passes during dark wakes. The Mac sleeps again seconds later, the pass freezes with its database session open, and the next attempt records it failed: 162 such passes in 7 days, 94 of them within 60 seconds of a `DarkWake` line of `pmset -g log` (#9177). A program needs three facts to avoid this: whether the system is in a dark wake now, a notice when that changes, and a notice before each sleep, also a sleep from a dark wake, with time to stop its work.

macOS has three push interfaces for the system power state:

- **`IORegisterForSystemPower`** (public, `IOPMLib.h`). Electron, Chromium, Bazel, netbird and most Go and Rust code use it. The kernel sends `kIOMessageSystemWillSleep` to its clients only when the system leaves a full wake. When a dark wake sleeps again, its clients get no message: the kernel clears their bit when there is no graphics capability (xnu `IOPMrootDomain.cpp:6485-6496`, `:6525-6528`). They get `kIOMessageSystemHasPoweredOn` only on entry to a full wake. Apple DTS: "kIOMessageSystemHasPoweredOn wasn't delivered is because Dark Wake isn't considered 'On'", and "we don't have any API for detecting DarkWake" (forum thread 770517, December 2024).
- **`kIOPriorityPowerStateInterest`** on `IOPMrootDomain` (every symbol in public headers: `kIOMessageSystemCapabilityChange` in `IOMessage.h:71`, `IOPMSystemCapabilityChangeParameters` in `IOPM.h:932`). It gives each capability change; slopus/happy uses it. But the headers document it for kernel clients only (`gIOPriorityPowerStateInterest`), and the kernel never waits for such a client, so it gives no time before a sleep.
- **IOPMConnection** (`IOPMConnectionCreate`, `IOPMConnectionSetNotification`, `IOPMConnectionSetDispatchQueue`, `IOPMConnectionAcknowledgeEvent`, `IOPMConnectionGetSystemCapabilities`). powerd gives each client every capability change, full to dark, dark to sleep and sleep to dark, and waits up to 28 seconds for its acknowledgement (`kPMConnectionNotifyTimeoutDefault`, `PMConnection.m:133`). `IOPMLibPrivate.h` calls it "a replacement for the existing IORegisterForSystemPower() API". It is Apple SPI: `IOKit.tbd` of the macOS 27 SDK exports each symbol, and no public header declares them. Apple's `pmset`, `pmtool` and mDNSResponder use it; so do SAP's power-monitoring-tool-for-macos and xai grok-build (`IOPMConnectionGetSystemCapabilities`).

## Decision

The helper reads the system power state from IOPMConnection. It declares the functions and constants that it calls in its own header, with the signatures of `IOPMLibPrivate.h` of IOKitUser. At start it reads `IOPMConnectionGetSystemCapabilities()`. It subscribes to the CPU, video, audio, network and disk capabilities, and maps each event with `IOPMIsASleep`, `IOPMIsADarkWake` and `IOPMIsAUserWake` to `sleep`, `darkWake` and `fullWake`. It acknowledges each event that is not a sleep at once, and a sleep when the package says the program is ready ([ADR 0004](./0004-a-will-sleep-waits-for-the-promises-given-to-waituntil.md)).

## Considered Options

- **`IORegisterForSystemPower`**, as Electron and Chromium. It cannot see a dark wake, and it gives no notice when a dark wake sleeps again, which is the case of #9177.
- **`IORegisterForSystemPower` for the sleep, with the IOPMConnection query for the state**, as xai grok-build. It still gives no notice before a sleep from a dark wake; grok-build holds a sleep assertion to cover it.
- **`kIOPriorityPowerStateInterest`.** It gives the changes, but no time before a sleep, and it uses a kernel interface from user space, which no header documents.
- **notify(3) `com.apple.powermanagement.systempowerstate` and the SCDynamicStore key `State:/IOKit/SystemPowerCapabilities`.** Both names come from the private header, the notification carries no acknowledgement, and on a Mac that had not slept the store key did not exist (probe, 2026-12-18).
- **IOPMConnection.** This option was selected: it is the one interface that gives every change and waits for the program.

## Consequences

- Apple promises nothing about a private interface. The darwin job of CI runs the helper on each new image of its runner (`xcode-27`, macOS 27, [ADR 0005](./0005-the-helper-is-built-on-a-mac-outside-build-and-a-macos-job-publishes-the-package.md)), so a change of IOPMConnection fails a test there first (root ADR 0005), as for the private `responsibility_get_pid_responsible_for_pid` of tcc ([tcc ADR 0004](../../../tcc/docs/adr/0004-the-client-comes-from-macos-through-node-ffi.md)).
- The App Store refuses private interfaces. The helper is for programs distributed outside it, with a Developer ID.
- Power source and thermal state come from public interfaces: `IOPSCreateLimitedPowerNotification` with `IOPSGetProvidingPowerSourceType`, and `ProcessInfo.thermalState` with `thermalStateDidChangeNotification`, read once before the helper subscribes, as `NSProcessInfo.h` asks.

## Confirmation

- Probe on a Mac mini, macOS 27.2.1, 2026-12-18, ad hoc signed, no entitlement: `IOPMConnectionCreate` returned 0, `IOPMConnectionGetSystemCapabilities` returned 0x1f, `IOPMGetCapabilitiesDescription` gave "FullWake:cpu disk net aud vid"; the registry property `System Capabilities` of `IOPMrootDomain` was 15.
- The SDK headers of macOS 27 declare no IOPMConnection symbol, and `IOKit.tbd` exports `_IOPMConnectionCreate`, `_IOPMConnectionSetNotification`, `_IOPMConnectionAcknowledgeEvent`, `_IOPMConnectionSetDispatchQueue`, `_IOPMGetCapabilitiesDescription` and `_IOPMIsADarkWake` (grep on the Mac mini, 2026-12-18).
- The live run 1 (2026-12-18, Mac mini, macOS 27.2.1, a recorder that acknowledged each will-sleep after 3 s): the helper wrote `fullWake`, then `darkWake` at 15:19:26, then `willSleep` from `darkWake` at 15:19:31.821 beside pmset's `Sleep … Entering Sleep state` at 15:19:31; powerd logged `PM Client Acks … [zukhruf-power-events is slow(3024 ms)]`; then `fullWake` at 15:21:54 beside `Wake from Deep Idle` at 15:21:55.
- The live run 3, through the package itself (`PowerHelper` and `PowerMonitor` of this build in a scratch consumer, the recipe program of docs/recipes/stop-work-before-the-system-sleeps.md): `fullWake -> darkWake`, `willSleep from darkWake`, the 2 s cleanup, powerd's `zukhruf-power-events is slow(2046 ms)`, then `sleep -> darkWake` at 12:51:38.289Z and `darkWake -> fullWake` 0.46 s later, beside pmset's `Wake from Deep Idle` at 15:51:38. A dark wake after a sleep is thus reported, the case of #9177.
- What no run showed: a maintenance dark wake from sleep that sleeps again with no full wake. Run 2 slept 1504 s on AC with no dark wake. The helper maps each event with one function (`system(capabilities)` of `src/helper/main.swift`), whatever the direction, and runs 1 and 3 proved that function for full to dark, dark to sleep, sleep to dark and dark to full.
