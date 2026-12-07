import { AsyncEntry } from '@napi-rs/keyring';

import { KeyringUnavailableError } from './keyring-unavailable-error.ts';

// @napi-rs/keyring 2.1.2 gives each error the code GenericFailure, so only the
// message tells PlatformFailure, NoStorageAccess and NoDefaultStore of
// keyring-core apart from the rest (ADR 0002).
const unreachable =
  /^(?:Platform failure|Couldn't access platform storage|No default store has been set)/;

/** One item of the secret store of the OS, named by its service and account. */
export class Entry {
  readonly #service: string;
  readonly #account: string;

  constructor(service: string, account: string) {
    this.#service = service;
    this.#account = account;
  }

  /** The stored value; undefined when no such item exists. */
  async getPassword(signal?: AbortSignal): Promise<string | undefined> {
    const password = await this.#call(
      (entry) => entry.getPassword(signal),
      signal,
    );
    return password ?? undefined;
  }

  /** Creates or replaces the item. */
  async setPassword(password: string, signal?: AbortSignal): Promise<void> {
    await this.#call((entry) => entry.setPassword(password, signal), signal);
  }

  /** true when an item was deleted, false when none existed. */
  async deleteCredential(signal?: AbortSignal): Promise<boolean> {
    return this.#call((entry) => entry.deleteCredential(signal), signal);
  }

  async #call<T>(
    operation: (entry: AsyncEntry) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    // The binding resolves even when the signal aborted before the call.
    signal?.throwIfAborted();
    try {
      // Built for each call: the constructor connects to the session bus and
      // throws when no Secret Service is on it (ADR 0001).
      const entry = new AsyncEntry(this.#service, this.#account, {
        linux: { store: 'secret-service' },
      });
      return await operation(entry);
    } catch (error) {
      if (Error.isError(error) && unreachable.test(error.message)) {
        throw new KeyringUnavailableError(this.#service, this.#account, error);
      }
      throw error;
    }
  }
}
