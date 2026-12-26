import { quote } from '@zukhruf/errors';

/**
 * The lock coordinator could not grant the key, because it could not mint a
 * fencing token for it. The key is not held. `cause` is the error of the token
 * source, made again from its message.
 */
export class GrantFailedError extends Error {
  readonly key: string;
  declare readonly cause: Error;

  constructor(key: string, cause: Error) {
    super(`The lock coordinator could not grant ${quote(key)}`, { cause });
    this.name = 'GrantFailedError';
    this.key = key;
  }
}
