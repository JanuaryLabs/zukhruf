# A helper process pushes the events as JSON lines

Status: Accepted 2026-12-18 (context-compiler #9177).

Decision-makers: the zukhruf session of 2026-12-18 (powerd paper), from probes of `node:ffi`, `zig cc` and `swiftc`, and elt's helpers.

IOKit delivers its power notifications on a CFRunLoop or a dispatch queue. Node's main thread runs libuv, not a CFRunLoop. Each way to bring the notifications to JavaScript must cross that gap:

- **`node:ffi`**, which tcc uses for a plain call ([tcc ADR 0004](../../../tcc/docs/adr/0004-the-client-comes-from-macos-through-node-ffi.md)). Its callbacks "must be invoked on the same system thread where they were created" (Node 26 `ffi` docs, `registerCallback`). A callback from an IOKit queue breaks that rule. The other way, reading the notification port from a JavaScript timer, is polling.
- **A native addon** (`.node`), as `@oomol-lab/mac-power-monitor`. It needs a toolchain at install or a prebuilt binary for each Node ABI, and a Node single executable application can load it only by writing it to a temporary file and calling `process.dlopen()` (Node SEA docs).
- **A helper process**, as elt's `eventkit-helper` (`@eltjs/sdk-apple-eventkit`) and `vision-worker`, and as Apple's own `pmset -g listen`, which prints each power event. The helper runs its own dispatch queue; the program reads lines.

## Decision

The package ships a helper executable, `zukhruf-power-events`, written in Swift, built for arm64 and the newest macOS, and signed ad hoc. `PowerHelper.start()` runs it through `Command` of `@zukhruf/process`, with no shell and an empty environment, so it ends with its parent.

The helper writes one JSON object on each line of its output, and reads one on each line of its input:

| Direction     | Line                                                                 | When                                             |
| ------------- | -------------------------------------------------------------------- | ------------------------------------------------ |
| helper → Node | `{"state":{"system":"fullWake","source":"ac","thermal":"nominal"}}`  | first, after it read each fact and subscribed    |
| helper → Node | `{"change":{"system":"darkWake","source":"ac","thermal":"nominal"}}` | each change of a fact                            |
| helper → Node | `{"willSleep":{"id":7,"from":"darkWake"}}`                           | an IOPMConnection event into sleep               |
| Node → helper | `{"acknowledge":7}`                                                  | every `waitUntil` promise of event 7 has settled |

The helper exits when its input closes. Its name is distinct because macOS keeps some caches for each executable name (context-compiler #3868), and because `powerd` is Apple's own process.

An app that bundles the helper copies it to `Contents/Helpers` and signs it with its own Developer ID and the hardened runtime. The helper needs no entitlement and no privacy grant: IOPMConnection, the power sources and the thermal state need none (probe, 2026-12-18).

## Considered Options

- **`node:ffi` in the process.** Callbacks must run on their own thread; the rest is polling.
- **A native addon.** A toolchain or an ABI matrix, and a temporary file in a single executable application.
- **Spawning `pmset -g listen`.** It acknowledges each sleep at once, so no work can settle; its format is an undocumented debug format; two of its handlers do not flush through a pipe (`pmset.m:3916-3955`); thermal needs a second process (`pmset -g thermlog`).
- **A helper in C, built with `zig cc` on Linux**, as the native libraries of sqlite-open ([sqlite-open ADR 0006](../../../../sqlite/open/docs/adr/0006-zig-builds-every-native-library-in-one-linux-job.md)). Zig has no macOS SDK: `zig cc -target aarch64-macos -framework IOKit` stops with `unable to find system framework "IOKit"` (2026-12-18). Calling IOKit through `dlopen` would copy the SDK's prototypes and constants with no compiler check, and the thermal state needs Foundation.
- **A Swift helper, built with `swiftc` on a Mac.** This option was selected. It is elt's shape, Swift reads Foundation's thermal state directly, and the private IOPMConnection functions are declared in a C header that `swiftc -import-objc-header` reads.

## Consequences

- The helper needs a Mac to build ([ADR 0005](./0005-the-helper-is-built-on-a-mac-outside-build-and-a-macos-job-publishes-the-package.md)).
- No Intel build: macOS 26 was the last release for Intel Macs, and the package targets the newest macOS only.
- The line protocol is the package's own. `FakePowerHelper` speaks it too ([ADR 0006](./0006-a-fake-helper-under-testing-stands-in-where-macos-cannot-sleep-on-demand.md)).

## Confirmation

- `node:ffi` on Node 26.14.0 has `registerCallback`; the Node docs give the same-thread rule (2026-12-18).
- The helper built with `xcrun swiftc -O -target arm64-apple-macos27` (Xcode 27.1, Swift 6.4) is signed ad hoc by the linker (`flags=0x20002(adhoc,linker-signed)`), writes its state line and exits 0 when its input closes. `PowerHelper` of this build, installed in a scratch consumer on the Mac mini with the published `@zukhruf/process`, `@zukhruf/async` and `zod`, read `{ system: 'fullWake', source: 'ac', thermal: 'nominal' }` (2026-12-18).
- A C probe with `IORegisterForSystemPower`, `IOPSNotificationCreateRunLoopSource` and the registry property `System Capabilities` built with `clang` on the Mac mini (Xcode 27.1, Swift 6.4) and printed `start caps=15` and `power-source AC Power`; `zig cc` 0.17.1 on Linux could not find IOKit (2026-12-18).
