import { once } from 'node:events';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { addAbortSignal } from 'node:stream';
import { text } from 'node:stream/consumers';

/** A GET in absolute form, as a client sends it to an HTTP proxy. */
export async function openThrough(
  proxy: URL,
  url: string,
  signal: AbortSignal,
  headers: http.OutgoingHttpHeaders = {},
): Promise<http.IncomingMessage> {
  const { host } = new URL(url);
  const request = http.get({
    host: proxy.hostname,
    port: proxy.port,
    path: url,
    headers: { host, ...headers },
    agent: false,
    signal,
  });
  const answered: unknown[] = await once(request, 'response');
  const response = answered[0];
  if (!(response instanceof http.IncomingMessage))
    throw new Error('The proxy gave no response.');
  return response;
}

export async function getThrough(
  ...request: Parameters<typeof openThrough>
): Promise<{ status: number | undefined; body: string }> {
  const response = await openThrough(...request);
  return { status: response.statusCode, body: await text(response) };
}

/** A CONNECT to `authority`, and then `request` through the tunnel. */
export async function connectThrough(
  proxy: URL,
  authority: string,
  signal: AbortSignal,
  request = '',
): Promise<{ status: number | undefined; answer: string }> {
  const connecting = http.request({
    host: proxy.hostname,
    port: proxy.port,
    method: 'CONNECT',
    path: authority,
    agent: false,
    signal,
  });
  const { promise, resolve, reject } = Promise.withResolvers<{
    status: number | undefined;
    socket: Duplex;
  }>();
  connecting
    .on('connect', ({ statusCode }, socket) =>
      resolve({ status: statusCode, socket }),
    )
    .on('error', reject)
    .end();
  const { status, socket } = await promise;
  if (request === '') {
    socket.destroy();
    return { status, answer: '' };
  }
  // squid closes a tunnel at the client's half-close, so the request must have
  // `Connection: close` and the socket stays open.
  socket.write(request);
  return { status, answer: await text(addAbortSignal(signal, socket)) };
}
