import type { SocketAddress } from 'node:net';

import type ssh2 from 'ssh2';

import { Server, type Serving, TcpEndpoint } from '@zukhruf/net';

/** Gives `server` each connection to a free port of 127.0.0.1. What the server accepts is the test's. The dispose destroys the open connections, so a test of a dial that fails first waits with `shutdown` until the dial has closed its own. */
export function serveSsh2(
  server: ssh2.Server,
): Promise<Serving<SocketAddress>> {
  return new Server((socket) => server.injectSocket(socket)).serve(
    new TcpEndpoint(),
  );
}
