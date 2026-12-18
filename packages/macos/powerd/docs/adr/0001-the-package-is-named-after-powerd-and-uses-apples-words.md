# The package is named after powerd and uses Apple's words

Status: Accepted 2026-12-18 (context-compiler #9177).

Decision-makers: the zukhruf session of 2026-12-18 (powerd paper), from root ADR 0013 and the naming survey of the research record macos-power-leaders (2026-12-18); the maintainer chose the name over `@zukhruf/power-management` ("@zukhruf/powerd", 2026-12-18).

Root [ADR 0013](../../../../../docs/adr/0013-macos-packages-share-one-folder-and-keep-their-names.md) names each macOS package after an Apple subsystem: launchd, the service manager; TCC, Transparency, Consent, and Control. Each name is clear alone, with no `macos-` prefix.

Every fact of this package is served by powerd, the power daemon of macOS (Apple's open-source project PowerManagement, which also builds `pmset`):

- IOPMConnection is powerd's client interface: powerd gets the capability changes from the kernel and sends them to each connection (`PMConnection.m` of PowerManagement; xnu `IOPMrootDomain.cpp:7345`, "App level capability change messages must only go to powerd").
- The power sources come from powerd (`pmset -g ps`).
- `pmset -g therm` reads the thermal warnings that powerd posts. The package reads the thermal state from Foundation, which gives the same four levels as Electron and Chromium.

The leaders name the concept differently: Electron `powerMonitor`, Chromium `base::PowerMonitor`, .NET `SystemEvents.PowerModeChanged`, WinRT `PowerManager`. Go has no power-event API in its standard library or in `golang.org/x/sys`.

## Decision

The package is `@zukhruf/powerd` in `packages/macos/powerd`, project `powerd`, tag `platform:darwin`. Its words are Apple's: `fullWake`, `darkWake` and `sleep` from `IOPMIsAUserWake`, `IOPMIsADarkWake` and `IOPMIsASleep`; `willSleep` from `kIOMessageSystemWillSleep` and `NSWorkspace.willSleepNotification`; `ac`, `battery` and `ups` from `IOPSGetProvidingPowerSourceType`; the four thermal levels of `NSProcessInfoThermalState`. The classes take the leaders' common word: `PowerMonitor`, as Electron and Chromium.

## Considered Options

- **`@zukhruf/power-monitor`**, the concept name of Electron and Chromium. It breaks the rule of ADR 0013 for the macOS folder, and npm users of Electron would expect Windows and Linux too.
- **`@zukhruf/pmset`**, the tool that users know. The package never runs `pmset`, and `pmset` changes settings, which the package never does.
- **`@zukhruf/power-management`**, the name of Apple's open-source project. It is long, and the project builds tools that the package does not use.
- **`@zukhruf/powerd`.** This option was selected.

## Consequences

- The package's npm description and keywords carry the words that a stranger searches for: sleep, wake, dark wake, power source, battery, thermal, macOS.
- powerd is Apple's name for a daemon. The helper has its own name, `zukhruf-power-events`, so that no process list shows two `powerd` ([ADR 0003](./0003-a-helper-process-pushes-the-events-as-json-lines.md)).

## Confirmation

- Naming table of the research record macos-power-leaders (2026-12-18): Electron `electron_api_power_monitor.cc:72-131`, Chromium `power_observer.h:13-87`, .NET `PowerModes`, WinRT `PowerManager`, xai grok-build `PowerState::{FullWake, DarkWake}`.
