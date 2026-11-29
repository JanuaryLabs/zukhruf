/**
 * A call that gets no answer, because the connection it went out on is gone:
 * the peer stopped, or this client closed. The peer may have run the call, so
 * the caller decides whether to make it again (StreamJsonRpc's
 * `ConnectionLostException`). A call that was in flight when its connection
 * was lost has the reason of the loss as its `cause`, when the connection
 * told one: the error that ended a worker thread, or its exit code, or the
 * error of a socket (rpc ADR 0007).
 */
export class ConnectionLostError extends Error {
  constructor(options?: ErrorOptions) {
    super('The connection was lost before the call was answered.', options);
    this.name = 'ConnectionLostError';
  }
}
