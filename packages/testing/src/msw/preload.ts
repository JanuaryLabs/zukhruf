import {
  Agent,
  type IncomingMessage,
  request as channelRequest,
} from 'node:http';

import { WebSocketInterceptor } from '@mswjs/interceptors/WebSocket';
import { HttpRequestInterceptor } from '@mswjs/interceptors/http';

import {
  type AnswerHead,
  type RequestHead,
  headLine,
  readHead,
} from './wire.ts';

/**
 * The preload of `MswInterception.preload`. A child process loads it with
 * `--import`. It sends each HTTP request of the child over the channel to the
 * interception, whose handlers answer it. A channel that fails, refuses the
 * request or is closed fails the request with a network error. An abort of the
 * request in the child ends its channel request. The child gets no WebSocket
 * connection: no handler answers one.
 */
const query = new URL(import.meta.url).searchParams;
const socketPath = query.get('socket');
const token = query.get('token');
if (socketPath === null || token === null) {
  throw new Error(
    'The preload of an interception needs its URL from MswInterception.preload, with the socket and the token in the query.',
  );
}
/** Marks a channel request, so the interceptor of the preload lets it through to the socket. */
const channelHeader = 'x-zukhruf-msw-channel';
/** The address of the channel, and the mark of each channel request. */
const channel = {
  socketPath,
  path: `/?${new URLSearchParams({ token })}`,
  headers: { [channelHeader]: token },
};

/** Keeps the channel connections open between requests; an idle connection does not hold the child alive. */
const agent = new Agent({ keepAlive: true });

/** Sends the channel request, and gives the channel response when its status line arrives. An abort of `signal` destroys the channel request and its response. */
function exchange(
  head: RequestHead,
  body: Uint8Array,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  channelRequest(
    {
      ...channel,
      method: 'POST',
      agent,
      signal,
    },
    resolve,
  )
    .on('error', reject)
    .end(Buffer.concat([headLine(head), body]));
  return promise;
}

/** The network error of a request that the interception does not answer. */
function networkError(request: Request): TypeError {
  return new TypeError(
    `The interception gave no answer to ${request.method} ${request.url}.`,
  );
}

const http = new HttpRequestInterceptor();
http.on('request', async ({ request, controller }) => {
  if (request.headers.get(channelHeader) === token) return;
  try {
    const channelResponse = await exchange(
      {
        method: request.method,
        url: request.url,
        headers: [...request.headers],
        body: request.body !== null,
      },
      new Uint8Array(await request.arrayBuffer()),
      request.signal,
    );
    if (channelResponse.statusCode !== 200) {
      channelResponse.destroy();
      controller.errorWith(networkError(request));
      return;
    }
    const [answer, body] = await readHead<AnswerHead>(channelResponse);
    // A listener that leaves the request unanswered lets it through.
    if (answer.kind === 'passthrough') {
      await body.cancel();
      return;
    }
    if (!answer.body) await body.cancel();
    controller.respondWith(new Response(answer.body ? body : null, answer));
  } catch {
    // The interceptor already failed an aborted request with the reason of its abort.
    if (request.signal.aborted) return;
    // Each failure of the channel: the interception is closed, or its process has ended.
    controller.errorWith(networkError(request));
  }
});
http.apply();

const webSocket = new WebSocketInterceptor();
webSocket.on('connection', ({ client }) => {
  client.socket.dispatchEvent(new Event('error'));
  client.close(1011, 'The interception answers no WebSocket connection.');
});
webSocket.apply();
