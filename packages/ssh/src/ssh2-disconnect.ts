/**
 * Every use of the internals of ssh2 1.17.0 for the server's
 * SSH_MSG_DISCONNECT. ssh2 is pinned exactly; re-check each line below on a
 * version bump.
 *
 * Why: ssh2 tells its caller nothing when the server disconnects with the
 * reason SSH_DISCONNECT_BY_APPLICATION. Its handler emits 'error' only for
 * the other reasons, with a text of its own, then ends the socket, so each
 * later channel open throws 'Not connected' (lib/utils.js:328-334), while its
 * 'end' and 'close' wait for the FIN of the server. ssh2 documents no event
 * for the message.
 *
 * - lib/protocol/Protocol.js:182-186: the `messageHandlers` of the config are
 *   `_protocol._handlers`.
 * - lib/protocol/handlers.misc.js:28-54: SSH_MSG_DISCONNECT is parsed, then
 *   handed to `_handlers.DISCONNECT(protocol, reason, description)`.
 * - lib/client.js:333-345: the client's handler, which emits 'error' for a
 *   reason other than BY_APPLICATION and calls `sock.end()`.
 */
import type ssh2 from 'ssh2';

declare module 'ssh2' {
  interface Client {
    readonly _protocol: ClientProtocol;
  }
  interface ClientProtocol {
    readonly _handlers: {
      DISCONNECT: (
        protocol: ClientProtocol,
        reason: number,
        description: string,
      ) => void;
    };
  }
}

/** Calls `disconnected` with the reason code and the description of the server's SSH_MSG_DISCONNECT when it arrives, before ssh2's own handler of it, so that it comes before the 'error' of that handler. */
export function onDisconnect(
  connection: ssh2.Client,
  disconnected: (reason: number, description: string) => void,
): void {
  const handlers = connection._protocol._handlers;
  const ssh2Handler = handlers.DISCONNECT;
  handlers.DISCONNECT = (protocol, reason, description) => {
    disconnected(reason, description);
    ssh2Handler(protocol, reason, description);
  };
}
