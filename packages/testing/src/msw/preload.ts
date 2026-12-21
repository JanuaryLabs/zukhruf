import {
  Agent,
  type IncomingMessage,
  request as channelRequest,
} from 'node:http';

import { WebSocketInterceptor } from '@mswjs/interceptors/WebSocket';
import { HttpRequestInterceptor } from '@mswjs/interceptors/http';
import { http, passthrough } from 'msw';
import { InterceptorSource, defineNetwork } from 'msw/experimental';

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
 * request or is closed fails the request with a network error. The child gets
 * no WebSocket connection: no handler answers one.
 */
const query = new URL(import.meta.url).searchParams;
const socketPath = query.get('socket');
const token = query.get('token');
if (socketPath === null || token === null) {
  throw new Error(
    'The preload of an interception needs its URL from MswInterception.preload, with the socket and the token in the query.',
  );
}
/** The address of the channel. */
const channel = { socketPath, path: `/?${new URLSearchParams({ token })}` };

/** Keeps the channel connections open between requests; an idle connection does not hold the child alive. */
const agent = new Agent({ keepAlive: true });

/** Sends the channel request, and gives the channel response when its status line arrives. */
function exchange(
  head: RequestHead,
  body: Uint8Array,
): Promise<IncomingMessage> {
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  channelRequest(
    {
      ...channel,
      method: 'POST',
      // The bypass marker of msw: the network of this preload sends the channel request to the socket.
      headers: { accept: 'msw/passthrough' },
      agent,
    },
    resolve,
  )
    .on('error', reject)
    .end(Buffer.concat([headLine(head), body]));
  return promise;
}

const forward = http.all('*', async ({ request }) => {
  try {
    const channelResponse = await exchange(
      {
        method: request.method,
        url: request.url,
        headers: [...request.headers],
        body: request.body !== null,
      },
      new Uint8Array(await request.arrayBuffer()),
    );
    if (channelResponse.statusCode !== 200) {
      channelResponse.destroy();
      return Response.error();
    }
    const [answer, body] = await readHead<AnswerHead>(channelResponse);
    if (answer.kind === 'passthrough') {
      await body.cancel();
      return passthrough();
    }
    if (!answer.body) await body.cancel();
    return new Response(answer.body ? body : null, answer);
  } catch {
    // Each failure of the channel: the interception is closed, or its process has ended.
    return Response.error();
  }
});

defineNetwork({
  sources: [
    new InterceptorSource({
      interceptors: [new HttpRequestInterceptor(), new WebSocketInterceptor()],
    }),
  ],
  handlers: [forward],
  onUnhandledFrame: 'error',
  context: { quiet: true },
}).enable();
