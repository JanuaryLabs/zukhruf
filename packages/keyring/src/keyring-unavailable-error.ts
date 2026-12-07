/**
 * The secret store of the OS cannot be reached: no Secret Service on the
 * session bus, a locked keychain, or access denied. The cause is the error of
 * @napi-rs/keyring. The next step: start or unlock the store, then try again.
 */
export class KeyringUnavailableError extends Error {
  override readonly name = 'KeyringUnavailableError';
  readonly service: string;
  readonly account: string;

  constructor(service: string, account: string, cause: Error) {
    super(
      `The keyring cannot be reached for service ${service}, account ${account}: ${cause.message}`,
      { cause },
    );
    this.service = service;
    this.account = account;
  }
}
