# Keyring

The secret store of the OS, seen from a program of this machine: where a password is kept between runs, encrypted and unlocked with the login of the user. The package owns how a program names an item and what a miss and an unreachable store look like. Which items a program reads comes from the caller.

## Language

**Keyring**:
The secret store of the OS: the Keychain on macOS, the Secret Service on Linux, the Credential Manager on Windows. The word of the Rust `keyring` crate, Python's `keyring` and gnome-keyring.
_Avoid_: Keychain (Apple's store only), vault, credential store (for the whole store)

**Secret Service**:
The freedesktop D-Bus API `org.freedesktop.secrets` that a keyring daemon serves on the session bus; on devbox the daemon is oo7, elsewhere often gnome-keyring or KWallet. The [Secret Service API](https://specifications.freedesktop.org/secret-service-spec/latest/).
_Avoid_: libsecret (a client library of it), keyutils (the kernel keyring, a different store)

**Entry**:
One item of the keyring, named by a service and an account. An `Entry` holds only the two names; each call reaches the keyring. The Rust crate's word.
_Avoid_: Credential (claude-pool and deepagents use it for a login file), key, secret (for the item)

**Service**:
The first name of an item: the program or the system the password is for, such as `openrouter`. The Keychain's `-s` and an attribute of the Secret Service.
_Avoid_: Namespace, application

**Account**:
The second name of an item: whose password it is within the service, such as `agent-backlog`. The Keychain's `-a`; the Rust crate calls it `user`.
_Avoid_: User (for the name), username

**Password**:
The value of an item, a UTF-8 string.
_Avoid_: Secret (the binary value that a later version may add), token

**Miss**:
No item has the service and the account. `getPassword` resolves `undefined`, `deleteCredential` resolves `false`, and the command exits with 1.
_Avoid_: Not found error, empty

**Unavailable**:
The keyring cannot be reached: no session bus, no Secret Service on it, a locked keychain, or access denied. Each call rejects with `KeyringUnavailableError`, and the command exits with 2.
_Avoid_: Locked (one of the reasons), offline
