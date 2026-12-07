# @zukhruf/keyring

Read, write and delete a password in the secret store of the OS, with one API on each OS: the Keychain on macOS, the Secret Service on Linux and the Credential Manager on Windows. An `Entry` names one item by its service and account. The `keyring` command does the same from a shell, and the value goes only through stdin and stdout, never through the arguments.

The package is a Gateway (Martin Fowler, _Patterns of Enterprise Application Architecture_) over [`@napi-rs/keyring`](https://github.com/Brooooooklyn/keyring-node), which wraps the Rust [`keyring`](https://crates.io/crates/keyring) crate. It keeps the names of the binding's `AsyncEntry`, and it pins the Linux store to the Secret Service, so a value never goes to the kernel keyring, which loses it at the next reboot ([ADR 0001](./docs/adr/0001-an-entry-pins-the-secret-service-on-linux-and-opens-the-binding-for-each-call.md)).

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/keyring
```

```ts
import { Entry } from '@zukhruf/keyring';

const entry = new Entry('openrouter', 'agent-backlog');
await entry.setPassword('the value');
console.log(await entry.getPassword()); // the value
console.log(await entry.deleteCredential()); // true
console.log(await entry.getPassword()); // undefined
```

## Read a password

`getPassword(signal?)` resolves with the value of the item, or `undefined` when no such item exists. The binding resolves `null` for a miss; the package gives `undefined`, so `=== undefined` is the one check.

## Write a password

`setPassword(password, signal?)` creates the item, or replaces its value when it exists.

## Delete a password

`deleteCredential(signal?)` resolves `true` when it deleted the item, and `false` when no such item existed. A failed delete rejects; it is never `false`.

## Stop a call

Each method takes an `AbortSignal`. A signal that aborted before the call rejects with its reason, and the call does not reach the store. The binding resolves such a call as if no signal was given, so the package checks the signal first.

## Use the keyring command

```sh
keyring get <service> <account>                     # the value and a newline on stdout
printf %s "$value" | keyring set <service> <account> # the value from stdin
keyring set <service> <account>                     # on a terminal: a hidden prompt on stderr
keyring del <service> <account>
```

- `set` reads the value from stdin and removes one trailing newline, so `echo value | keyring set …` stores `value`. On a terminal it asks with a hidden prompt.
- `set` refuses a value in its arguments: the process list of the OS shows the arguments to each user ([ADR 0003](./docs/adr/0003-the-command-takes-the-value-from-stdin-or-a-hidden-prompt-and-never-from-its-arguments.md)).
- A miss writes nothing, so a shell can write `keyring get s a || …`.

| Exit code | When                                                                     |
| --------- | ------------------------------------------------------------------------ |
| 0         | done                                                                     |
| 1         | no such item (`get`, `del`)                                              |
| 2         | the store cannot be reached (`KeyringUnavailableError`)                  |
| 64        | usage: a verb, the service or the account is missing, or a word is extra |
| 70        | another error; its message is on stderr                                  |

## Each call and what happens underneath

| Call                             | What happens underneath                                                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new Entry(service, account)`    | Keeps the two names. It opens nothing.                                                                                                               |
| `entry.getPassword(signal)`      | Checks the signal, builds an `AsyncEntry` with `{ linux: { store: 'secret-service' } }`, calls its `getPassword`, and turns `null` into `undefined`. |
| `entry.setPassword(value, s)`    | The same, with `setPassword`.                                                                                                                        |
| `entry.deleteCredential(signal)` | The same, with `deleteCredential`.                                                                                                                   |
| `keyring get s a`                | `new Entry(s, a).getPassword()`, then the value and `\n` on stdout.                                                                                  |

## Errors

| Error                     | When                                                                                                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `KeyringUnavailableError` | The store cannot be reached: no Secret Service on the session bus, no session bus, a locked keychain, or access denied. It holds `service` and `account`, and its `cause` is the error of the binding. |
| the error of the binding  | Each other error, unchanged: a value that is too long for the store, an invalid name, two items that match (Ambiguous), a value that is not UTF-8.                                                     |

The binding gives each error the code `GenericFailure`, so the package reads the class from the start of the message ([ADR 0002](./docs/adr/0002-keyringunavailableerror-is-read-from-the-message-of-the-binding-until-the-binding-gives-codes.md)).

## What the package does not do

- **Fall back to another store.** On Linux without a Secret Service, each call rejects with `KeyringUnavailableError`. It never writes to the kernel keyring or to a file ([ADR 0001](./docs/adr/0001-an-entry-pins-the-secret-service-on-linux-and-opens-the-binding-for-each-call.md)).
- **Unlock a store or ask for access.** That is the job of the OS: the Keychain shows its own dialog, and oo7 or gnome-keyring unlock at login.
- **Read `$CREDENTIALS_DIRECTORY` or systemd-creds.** They are systemd's API for one service, a different store.
- **Synchronous calls.** No consumer reads a secret synchronously.
- **Later, on the map:** binary secrets (`getSecret`, `setSecret`), `findCredentials(service)`, and a keychain path on macOS.

## The same concepts in other systems

| Concept                     | Other systems                                                                                                                                                                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An item named by two names  | Rust [`keyring::Entry::new(service, user)`](https://docs.rs/keyring/latest/keyring/struct.Entry.html), Go [`zalando/go-keyring`](https://github.com/zalando/go-keyring) `Get(service, user)`, Python [`keyring`](https://github.com/jaraco/keyring) `get_password(service, username)` |
| The command                 | Python `keyring get`, `set` and `del <service> <username>`; macOS `security find-generic-password -s -a -w`; Linux `secret-tool lookup`                                                                                                                                               |
| A miss                      | Python returns `None`, and `keyring get` exits with 1; Go returns `ErrNotFound`; Rust returns `Error::NoEntry`                                                                                                                                                                        |
| The store cannot be reached | Rust `Error::PlatformFailure` and `Error::NoStorageAccess`; Python `keyring.errors.NoKeyringError`                                                                                                                                                                                    |

## Why not the binding alone

`@napi-rs/keyring` does the work, and this package adds three facts that each caller would repeat: the pin to the Secret Service (one consumer forgot it and wrote to the kernel keyring), `undefined` for a miss (its typings of 2.1.0 and 2.1.2 disagree, and it resolves `null`), and one error class for an unreachable store. It has no command. `cross-keychain` cannot pin the Secret Service, and its Linux backend needs `secret-tool`.

## API

```ts
/** One item of the secret store of the OS, named by its service and account. */
export class Entry {
  constructor(service: string, account: string);
  /** The stored value; undefined when no such item exists. */
  getPassword(signal?: AbortSignal): Promise<string | undefined>;
  /** Creates or replaces the item. */
  setPassword(password: string, signal?: AbortSignal): Promise<void>;
  /** true when an item was deleted, false when none existed. */
  deleteCredential(signal?: AbortSignal): Promise<boolean>;
}

/** The secret store of the OS cannot be reached. cause = the error of @napi-rs/keyring. */
export class KeyringUnavailableError extends Error {
  readonly service: string;
  readonly account: string;
  constructor(service: string, account: string, cause: Error);
}
```

## Documentation

- [ADR 0001](./docs/adr/0001-an-entry-pins-the-secret-service-on-linux-and-opens-the-binding-for-each-call.md): an entry pins the Secret Service on Linux and opens the binding for each call.
- [ADR 0002](./docs/adr/0002-keyringunavailableerror-is-read-from-the-message-of-the-binding-until-the-binding-gives-codes.md): `KeyringUnavailableError` is read from the message of the binding until the binding gives codes.
- [ADR 0003](./docs/adr/0003-the-command-takes-the-value-from-stdin-or-a-hidden-prompt-and-never-from-its-arguments.md): the command takes the value from stdin or a hidden prompt and never from its arguments.

## Development

The tests read and write the real store of the machine, with a new service name for each test (`zukhruf-keyring-test.<uuid>`), and delete each item in `finally`. A machine with no reachable store (CI) skips them and names the reason. The tests that make the store unreachable set `DBUS_SESSION_BUS_ADDRESS` to a missing socket in a child process, so they run on each Linux machine and are skipped on macOS and Windows.

```sh
npx nx run keyring:test
```

- `src/entry.ts`: `Entry`.
- `src/keyring-unavailable-error.ts`: `KeyringUnavailableError`.
- `src/cli.ts`: the `keyring` command.
