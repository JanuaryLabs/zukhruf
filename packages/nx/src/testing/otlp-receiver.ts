import { once } from 'node:events';
import { type Server, createServer } from 'node:http';
import { text } from 'node:stream/consumers';

import { parseJson } from '@nx/devkit';

/** An OTLP/JSON value of the kinds that the tests read. */
interface Value {
  stringValue?: string;
}

interface Attribute {
  key: string;
  value: Value;
}

/** The parts of an OTLP logs request that the tests read. */
interface LogsRequest {
  resourceLogs: {
    resource: { attributes: Attribute[] };
    scopeLogs: {
      logRecords: { body: Value; attributes: Attribute[] }[];
    }[];
  }[];
}

/** One log record as it arrived, with the resource that it names. */
export interface ReceivedLog {
  resource: Record<string, string | undefined>;
  body: string;
  attributes: Attribute[];
}

/**
 * An OTLP collector on a free port of 127.0.0.1. It keeps the path and the logs
 * of each request, and answers each with `status`.
 */
export async function otlpReceiver(status = 200) {
  const paths: string[] = [];
  const logs: ReceivedLog[] = [];
  const server = createServer((request, response) => {
    void text(request).then((body) => {
      paths.push(request.url ?? '');
      logs.push(...receivedLogs(parseJson<LogsRequest>(body)));
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end('{}');
    });
  });
  return {
    endpoint: await listen(server),
    paths,
    logs,
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  };
}

/**
 * A collector that is down, on 127.0.0.1: `refuses` has no listener on its
 * port, and `never answers` takes each request and leaves it open.
 */
export async function collectorThatIsDown(how: 'refuses' | 'never answers') {
  const server = createServer(() => {});
  const endpoint = await listen(server);
  if (how === 'refuses') await server[Symbol.asyncDispose]();
  return {
    endpoint,
    [Symbol.asyncDispose]: async () => {
      server.closeAllConnections();
      if (server.listening) await server[Symbol.asyncDispose]();
    },
  };
}

/** Listens on a free port of 127.0.0.1, and gives the endpoint. */
async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('The receiver has no port');
  return `http://127.0.0.1:${address.port}`;
}

function receivedLogs({ resourceLogs }: LogsRequest): ReceivedLog[] {
  return resourceLogs.flatMap(({ resource, scopeLogs }) =>
    scopeLogs
      .flatMap(({ logRecords }) => logRecords)
      .map(({ body, attributes }) => ({
        resource: Object.fromEntries(
          resource.attributes.map(({ key, value }) => [key, value.stringValue]),
        ),
        body: body.stringValue ?? '',
        attributes,
      })),
  );
}
