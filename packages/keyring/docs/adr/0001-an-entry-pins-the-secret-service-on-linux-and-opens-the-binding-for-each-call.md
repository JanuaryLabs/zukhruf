# An Entry pins the Secret Service on Linux and opens the binding for each call

Status: Accepted 2026-12-07 (backlog #6350).

Decision-makers: Ezz, on 2026-12-07, for the pin: he approved the API on paper, whose divergence (1) says "the constructor takes no options: the Linux store is always `secret-service`". The zukhruf implementer session of #6350 step 1, for the build of the binding's entry in each call, from the probe below.

On Linux, `@napi-rs/keyring` 2.1.2 picks a store when no option names one: the Secret Service, and the kernel keyring (keyutils) when no Secret Service answers (`LinuxEntryOptions.store` in its `index.d.ts`). The kernel keyring keeps a value in memory only, so a reboot loses it. A caller that forgets the option writes there with no error: deepagents' claude `local-credentials.ts` builds its entry with no option.

The constructor of the binding's `AsyncEntry` connects to the session bus. With no bus, or with no Secret Service on it, the constructor throws at once; it does not return an entry whose calls reject. Probe on devbox, with `{ linux: { store: 'secret-service' } }`:

| Environment                                             | `new AsyncEntry(...)`                                                                                          |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| the user's bus, oo7 running                             | an entry; `getPassword()` resolves `null` for a miss                                                           |
| `DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent`       | throws `Platform failure: DBus error: Failed to connect to socket /nonexistent: No such file or directory`     |
| no `DBUS_SESSION_BUS_ADDRESS`, no `XDG_RUNTIME_DIR` bus | throws `Platform failure: DBus error: Using X11 for dbus-daemon autolaunch was disabled at compile time, …`    |
| `dbus-run-session` (a bus with no Secret Service)       | throws `Platform failure: DBus error: The name org.freedesktop.secrets was not provided by any .service files` |

## Decision

- Each call of `Entry` builds an `AsyncEntry` with `{ linux: { store: 'secret-service' } }`. The option is not a parameter of `Entry`.
- `new Entry(service, account)` keeps the two names and opens nothing. `getPassword`, `setPassword` and `deleteCredential` build the binding's entry inside the call, so an unreachable store rejects the call with `KeyringUnavailableError` and never throws from the constructor.
- macOS and Windows ignore the option; it costs nothing there.

## Considered Options

- **Pass the options of the binding through `Entry`.** Each caller would have to repeat the pin, and the one that forgets it loses its values at the next reboot.
- **Build the binding's entry once, in the constructor of `Entry`.** The constructor of `Entry` would throw `KeyringUnavailableError` synchronously, and an `Entry` built before the keyring daemon started would stay broken. The API on paper has asynchronous calls only.
- **Build it in each call.** This option was selected. It costs one connect to the session bus for each call; the probe of #6350 measured 3.3 ms for a read through oo7.

## Consequences

- On Linux, a machine with no Secret Service cannot use the package; each call rejects with `KeyringUnavailableError`. CI has none, so the tests that need a store skip there.
- A daemon that starts after an `Entry` was built serves its next call.

## Confirmation

- `src/keyring.test.ts`: "getPassword rejects with KeyringUnavailableError … it never falls back to another store", and the same for `setPassword` and `deleteCredential`, run in a child with `DBUS_SESSION_BUS_ADDRESS` set to a missing socket.
- Mutation M1 (the option removed from `src/entry.ts`): CAUGHT, 3 tests failed, because the binding then falls back to the kernel keyring and the calls resolve. Mutation M4 (the binding's error rethrown as it is): CAUGHT, 3 tests failed. Both by the write-test skill's `mutate.mjs`, on devbox, 2026-12-07.
