import { isAbortError } from '@ai-sdk/provider-utils';
import { AISDKError, APICallError, RetryError } from 'ai';

import { isErrno } from '@zukhruf/fs';
import { modelCallError } from '@zukhruf/model-middleware/calls';

import { BatchSdkError } from './batch-sdk-error.ts';

// The one exit of the package: what a thrown error is once it leaves in a
// rejection, a refusal or an event (ADR 0015). A failed result of a LocalBatch
// takes its message from here too, while its type and statusCode stay those of
// the error that was thrown. The reason of an aborted signal
// leaves as it is, also from inside an error of the AI SDK. A failed model call
// leaves as a ModelCallError. Any other error of the AI SDK, and Node's for a
// text that is no URL, leaves as a BatchSdkError. Neither has a request or an
// answer in its fields. Every other error leaves as the same object. A refused
// start proves that the provider said no, also when the signal aborted in the
// answer, so a refusal gives no signal. The reason itself is no refusal
// (isReason).
export function leaving(error: Error, signal: undefined): Error;
export function leaving(
  error: unknown,
  signal: AbortSignal | undefined,
): unknown;
export function leaving(
  error: unknown,
  signal: AbortSignal | undefined,
): unknown {
  const chain = causes(error);
  // Only an error of the abort gives way to the reason: the one that names a
  // batch the file could not be saved with is the only record of that batch.
  if (signal?.aborted && (isAbortError(error) || chain.has(signal.reason)))
    return signal.reason;
  // Below the abort, because the reason can be the RetryError of another call.
  if (RetryError.isInstance(error)) return leaving(error.lastError, signal);
  const failed = modelCallError(error);
  if (failed !== undefined) return failed;
  // The AI Gateway's errors are no AISDKError, and have one as their cause. The
  // AI SDK gives the url of a tool result to new URL, whose error holds it.
  return Error.isError(error) &&
    (isErrno(error, 'ERR_INVALID_URL') ||
      chain.values().some((each) => AISDKError.isInstance(each)))
    ? new BatchSdkError(error)
    : error;
}

// Whether error is the reason of the aborted signal, which can be the error of
// another call and so proves nothing about this one. For a reason with a code
// of the network, the AI SDK throws an APICallError around it, or a copy with
// its cause, so the two share an object. A status with the reason itself below
// it is this call's own answer, whose body the abort cut.
export function isReason(
  error: unknown,
  signal: AbortSignal | undefined,
): boolean {
  if (signal?.aborted !== true) return false;
  if (causes(error).isDisjointFrom(causes(signal.reason))) return false;
  return !(
    APICallError.isInstance(error) &&
    error.statusCode !== undefined &&
    error.cause === signal.reason
  );
}

// The error and each cause below it.
function causes(error: unknown): ReadonlySet<unknown> {
  const found = new Set([error]);
  // The loop also visits what it adds, and a Set holds a cycle once.
  for (const each of found)
    if (Error.isError(each) && each.cause !== undefined) found.add(each.cause);
  return found;
}
