# KeyringUnavailableError is read from the message of the binding until the binding gives codes

Status: Accepted 2026-12-07 (backlog #6350).

Decision-makers: Ezz, on 2026-12-07: he approved the API on paper, whose divergence (4) says "`KeyringUnavailableError` covers PlatformFailure, NoStorageAccess and NoDefaultStore. On 2.1.2 it can only be classified by the message prefix, because every code is GenericFailure. Once the next release ships #160 it uses `error.code`."

The Rust `keyring-core` crate has an error kind for each case: `PlatformFailure`, `NoStorageAccess`, `NoEntry`, `BadEncoding`, `BadDataFormat`, `BadStoreFormat`, `TooLong`, `Invalid`, `Ambiguous`, `NoDefaultStore`, `NotSupportedByStore`. `@napi-rs/keyring` 2.1.2 gives each JavaScript error the code `GenericFailure` (probe: `err.code` for a missing session bus). The message starts with the `Display` text of the kind. The `.node` binary of 2.1.2 for linux-x64-gnu holds these texts: `Platform failure: `, `Couldn't access platform storage: ` and `No default store has been set, so cannot search or create entries`.

## Decision

- An error of the binding whose message starts with `Platform failure`, `Couldn't access platform storage` or `No default store has been set` becomes a `KeyringUnavailableError` with `service`, `account` and the binding's error as `cause`.
- Each other error propagates unchanged.
- When a release of `@napi-rs/keyring` gives `error.code` for each kind (upstream #160), the check reads the code and this ADR is superseded.

## Considered Options

- **Wait for the release with codes.** No release has it: `npm view @napi-rs/keyring version` gives 2.1.2 on 2026-12-07.
- **Make each error of the binding a `KeyringUnavailableError`.** A value that is too long or an ambiguous match is a bug of the caller, and a retry after the user unlocks the store does not fix it.
- **Read the start of the message.** This option was selected.

## Consequences

- A release of the binding that changes the texts turns an unreachable store into a plain error. The tests that make the store unreachable catch that on Linux.
- The macOS texts are unchecked: a locked keychain is expected to give `NoStorageAccess`. The manual round trip on a Mac (plan step "Verification") checks it.

## Confirmation

- `src/keyring.test.ts`: the three "rejects with KeyringUnavailableError" tests check `instanceof`, `service`, `account` and a `cause` whose message starts with `Platform failure`; the three "exits with 2" tests check the command.
- Mutation M4 (the binding's error rethrown in place of `KeyringUnavailableError`): CAUGHT, 3 tests failed (`mutate.mjs`, devbox, 2026-12-07).
