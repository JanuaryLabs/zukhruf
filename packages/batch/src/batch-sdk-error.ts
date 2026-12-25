import {
  APICallError,
  InvalidArgumentError,
  InvalidMessageRoleError,
  InvalidPromptError,
  NoSuchProviderReferenceError,
  UnsupportedFunctionalityError,
  UnsupportedModelVersionError,
} from 'ai';

import { isErrno } from '@zukhruf/fs';

import { errors } from './errors.ts';

// The classes whose message names an id, an option, a role or a file type, and
// never a value of a request or of an answer. The message of any other can hold
// one: a TypeValidationError writes the whole value into it (ADR 0015).
const told = [
  InvalidArgumentError,
  InvalidMessageRoleError,
  InvalidPromptError,
  NoSuchProviderReferenceError,
  UnsupportedFunctionalityError,
];

// Whether the message of error holds no value of a request or of an answer. Of
// a 2xx that cannot be read it is the AI SDK's own; of a 3xx it is the
// provider's words, with no limit. ERR_INVALID_URL has the text in a field, and
// a fixed message. An UnsupportedModelVersionError names the version, the
// provider and the model. It has no isInstance of its own: the one it inherits
// is true for every AISDKError, so it cannot be in told.
function tells(error: Error): boolean {
  if (APICallError.isInstance(error))
    return (
      error.statusCode !== undefined &&
      error.statusCode >= 200 &&
      error.statusCode < 300
    );
  return (
    told.some((kind) => kind.isInstance(error)) ||
    error instanceof UnsupportedModelVersionError ||
    isErrno(error, 'ERR_INVALID_URL')
  );
}

// An error that is no failed model call, and is one of the AI SDK, has one
// under it, or is Node's for a text that is no URL. It has none of its fields
// and not its cause, which hold requests and answers (ADR 0015). type is the
// name of the error, such as AI_InvalidPromptError. No person can fix it by a
// setting, so it has no mark, and report gives its stack.
export class BatchSdkError extends Error {
  override readonly name = 'BatchSdkError';

  static {
    errors.brand(this, 'BatchSdkError');
  }

  readonly type: string;

  constructor(error: Error) {
    super(
      tells(error)
        ? error.message
        : `${error.name} was thrown. Its message can hold a request or an answer, so it is left out.`,
    );
    this.type = error.name;
  }
}
