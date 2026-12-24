import {
  APICallError,
  InvalidArgumentError,
  InvalidPromptError,
  LoadAPIKeyError,
  LoadSettingError,
  NoSuchModelError,
  UnsupportedFunctionalityError,
} from 'ai';

import { isErrno } from '@zukhruf/fs';

// Errors about the request itself, thrown before it is sent.
const unsent = [
  InvalidArgumentError,
  InvalidPromptError,
  LoadAPIKeyError,
  LoadSettingError,
  NoSuchModelError,
  UnsupportedFunctionalityError,
];

// No connection was made, so no byte of the request left.
const unconnected = [
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
];

// Whether the error of a batch start proves that no batch exists (ADR 0013).
// Any other error leaves it unknown: an unreadable 200 and a socket dropped
// after the body are APICallErrors too, of a batch that may run.
export function nothingStarted(error: unknown): error is Error {
  if (!Error.isError(error)) return false;
  if (APICallError.isInstance(error) && error.statusCode !== undefined)
    return refusing(error.statusCode);
  return (
    unsent.some((kind) => kind.isInstance(error)) ||
    unconnected.some((code) => isErrno(error.cause, code))
  );
}

// 408 and 409 can come from a request that the provider still works on. 503
// and 529 are proof by Ezz's ruling of 2026-12-24, not by a provider's page.
function refusing(status: number): boolean {
  if (status === 503 || status === 529) return true;
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}
