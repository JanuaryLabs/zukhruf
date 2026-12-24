/**
 * The answer to a call whose returned value, or thrown value that is no error,
 * the peer's channel refused to carry, such as a value that the structured
 * clone cannot clone. A thrown error crosses without the refused fields
 * instead (rpc ADR 0008). The method ran on the peer, so the caller decides
 * whether to make the call again. The `cause` is the channel's refusal
 * (StreamJsonRpc's `RemoteSerializationException`).
 */
export class RemoteSerializationError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'The peer ran the method, but its channel refused to carry the answer.',
      options,
    );
    this.name = 'RemoteSerializationError';
  }
}
