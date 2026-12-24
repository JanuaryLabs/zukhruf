import { EventEmitter, addAbortListener } from 'node:events';

import type { Connection, ConnectionEvents } from '@zukhruf/rpc';

/** One end of a connection, and what its peer does and saw. */
interface ScriptedPeer<Outgoing, Incoming> {
  readonly connection: Connection<Outgoing>;
  readonly sent: Outgoing[];
  readonly refs: ('ref' | 'unref')[];
  readonly closes: number;
  deliver: (message: Incoming) => boolean;
  drop: () => boolean;
}

/** One end of a connection whose peer is driven by the test. */
export function scriptedPeer<Outgoing, Incoming>(
  onSend: (message: Outgoing) => Promise<void> = async () => {},
): ScriptedPeer<Outgoing, Incoming> {
  const sent: Outgoing[] = [];
  const refs: ('ref' | 'unref')[] = [];
  let closes = 0;
  const connection: Connection<Outgoing> = Object.assign(
    new EventEmitter<ConnectionEvents>(),
    {
      async send(message: Outgoing) {
        sent.push(message);
        await onSend(message);
      },
      ref() {
        refs.push('ref');
      },
      unref() {
        refs.push('unref');
      },
      async close() {
        closes++;
      },
    },
  );
  return {
    connection,
    sent,
    refs,
    get closes() {
      return closes;
    },
    deliver: (message: Incoming) => connection.emit('message', message),
    drop: () => connection.emit('close'),
  };
}

interface ConnectCall<Outgoing> {
  signal: AbortSignal;
  resolve(connection: Connection<Outgoing> | undefined): void;
  reject(error: unknown): void;
}

/** A connector whose every `connect` waits until the test settles it, or rejects once aborted. */
export function scriptedConnector<Outgoing>() {
  const calls: ConnectCall<Outgoing>[] = [];
  return {
    connector: {
      connect(signal: AbortSignal) {
        const { promise, resolve, reject } = Promise.withResolvers<
          Connection<Outgoing> | undefined
        >();
        // Fires for a signal that already aborted, and for an abort event that an earlier listener stopped.
        addAbortListener(signal, () => reject(signal.reason));
        calls.push({ signal, resolve, reject });
        return promise;
      },
    },
    calls,
  };
}
