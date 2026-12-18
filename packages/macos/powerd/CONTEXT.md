# powerd

The power state of macOS, in the words of powerd, the power daemon, and of the IOKit headers that it serves: the system power state (full wake, dark wake, sleep), the power source and the thermal state, and the changes of each. The words are Apple's, from `IOPMLib.h`, `IOPM.h`, `IOPowerSources.h` and `NSProcessInfo.h` of the macOS SDK, `IOPMLibPrivate.h` of IOKitUser, and `pmset -g log`. The package owns no policy: what a program does at a change stays in the program.

## Language

**System power state**:
What the system can do now, read from its capabilities: a **full wake**, a **dark wake** or **sleep**. powerd gives it as capability bits (`kIOPMCapabilityCPU` 0x1, `kIOPMCapabilityVideo` 0x2, `kIOPMCapabilityAudio` 0x4, `kIOPMCapabilityNetwork` 0x8, `kIOPMCapabilityDisk` 0x10, `IOPMLibPrivate.h`), and the functions `IOPMIsAUserWake`, `IOPMIsADarkWake` and `IOPMIsASleep` read them. In code: `SystemPowerState`.
_Avoid_: Power mode (the word of .NET for Windows), awake (it does not tell a dark wake from a full wake)

**Full wake**:
The system runs with graphics on: the display can show, and a user can be there. `pmset -g log` writes it as `Wake` or `FullWake`. In code: `fullWake`.
_Avoid_: User wake (Apple's function name `IOPMIsAUserWake`, kept only in citations), on

**Dark wake**:
The system runs its CPU, and often the network and the disk, with graphics and audio off. macOS makes one for maintenance, Power Nap and network keep-alive, about every 17 minutes on a sleeping MacBook, and sleeps again after a few seconds. `pmset -g log` writes it as `DarkWake`. Apple DTS: "Dark Wake isn't considered 'On'" (forum thread 770517). In code: `darkWake`.
_Avoid_: Maintenance wake (one cause of a dark wake, not all), Power Nap (a feature that uses dark wakes), background wake

**Sleep**:
The system stops the CPU. A process sees this state only between the will-sleep and the moment macOS stops it. In code: `sleep`.
_Avoid_: Suspend (Electron's and Chromium's word), hibernate (one kind of sleep, set by `pmset hibernatemode`)

**Will-sleep**:
The notice that the system will sleep, from a full wake or a dark wake. powerd waits for each client to acknowledge it (`IOPMConnectionAcknowledgeEvent`), at most 28 seconds. In code: the `willSleep` event and its `WillSleepEvent`.
_Avoid_: Suspend, sleep event (it comes before the sleep)

**Acknowledgement**:
The answer of a client to a will-sleep: the client is ready, and the system may sleep. The package writes it when every promise given to `waitUntil()` has settled.
_Avoid_: Allow (the word of the older `IOAllowPowerChange`), ack (in prose)

**Power source**:
What feeds the Mac now: AC, a battery or a UPS, as `IOPSGetProvidingPowerSourceType` gives it (`"AC Power"`, `"Battery Power"`, `"UPS Power"`, `IOPowerSources.h`). In code: `PowerSource`, with `ac`, `battery` and `ups`.
_Avoid_: Power supply (WinRT's word for the adapter), charger, plugged in

**Thermal state**:
How hot the system is, in the four levels of Foundation's `NSProcessInfoThermalState`: nominal, fair, serious, critical (`NSProcessInfo.h`). Electron, Chromium and the W3C Compute Pressure API use the same four words. In code: `ThermalState`.
_Avoid_: Temperature (macOS gives no degrees here), thermal pressure (the word of a private notify key)

**Power state**:
The three facts together: the system power state, the power source and the thermal state. In code: `PowerState`.
_Avoid_: Status, power info

**Helper**:
The executable `zukhruf-power-events` that the package starts. It listens to powerd and writes the power state and each change as a JSON line, and it reads the acknowledgements from its input. In code: `PowerHelper` is the helper at a path.
_Avoid_: Daemon (it is a child of the program, not a launchd job), agent, native module

**Monitor**:
One running helper, the state that it last wrote, and its events. In code: `PowerMonitor`.
_Avoid_: Watcher, listener, observer (the word of Chromium's interfaces)
