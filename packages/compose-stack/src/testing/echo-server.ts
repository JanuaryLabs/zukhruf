import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from 'node:http';
import { connect } from 'node:net';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

/** What the server got, as it was on the wire. */
export interface Echoed {
  readonly name: string;
  readonly method: string;
  readonly url: string;
  readonly headers: readonly string[];
  readonly body: string;
}

/** Whether a TCP connection opens from where this runs. */
function reach(host: string, port: number): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  const socket = connect({ host, port })
    .on('connect', () => {
      socket.destroy();
      resolve('connected');
    })
    .on('error', (error) => resolve(String(error)));
  return promise;
}

/** Sends back what it gets. `/stream` waits after its first event for a `/release`. */
export function echoServer() {
  const streams: ServerResponse[] = [];
  const answer = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const { method = '', url = '', rawHeaders } = request;
    const { pathname, searchParams } = new URL(url, 'http://echo');
    switch (pathname) {
      case '/stream':
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: first\n\n');
        streams.push(response);
        return;
      case '/release':
        for (const stream of streams.splice(0)) stream.end('data: second\n\n');
        response.end('released');
        return;
      case '/redirect':
        response.writeHead(302, { location: searchParams.get('to') ?? '' });
        response.end();
        return;
      case '/reach':
        response.end(
          await reach(
            searchParams.get('host') ?? '',
            Number(searchParams.get('port')),
          ),
        );
        return;
      default: {
        const echoed: Echoed = {
          name: process.env['NAME'] ?? '',
          method,
          url,
          headers: rawHeaders,
          body: await text(request),
        };
        response.end(JSON.stringify(echoed));
      }
    }
  };
  return createServer((request, response) => void answer(request, response));
}

// The program of a container: the ports are its arguments.
if (import.meta.main) {
  const { positionals } = parseArgs({ allowPositionals: true });
  for (const port of positionals) echoServer().listen(Number(port));
}
