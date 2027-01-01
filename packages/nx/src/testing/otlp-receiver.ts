import { once } from 'node:events';
import { type Server, createServer } from 'node:http';
import { text } from 'node:stream/consumers';

import { parseJson } from '@nx/devkit';

/** An OTLP/JSON value. */
interface Value {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: number;
  doubleValue?: number;
  arrayValue?: { values: Value[] };
  kvlistValue?: { values: Attribute[] };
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
      logRecords: {
        body: Value;
        attributes: Attribute[];
        traceId?: string;
        spanId?: string;
      }[];
    }[];
  }[];
}

/** One log record as it arrived, with the resource that it names. */
export interface ReceivedLog {
  resource: Record<string, unknown>;
  body: unknown;
  attributes: Record<string, unknown>;
  traceId: string | undefined;
  spanId: string | undefined;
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
 * A collector on 127.0.0.1 that takes each request and leaves it open.
 */
export async function collectorThatNeverAnswers() {
  const server = createServer(() => {});
  const endpoint = await listen(server);
  return {
    endpoint,
    [Symbol.asyncDispose]: async () => {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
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

function decoded(value: Value): unknown {
  if (value.kvlistValue) return decodedAll(value.kvlistValue.values);
  if (value.arrayValue) return value.arrayValue.values.map(decoded);
  return Object.values(value)[0];
}

const decodedAll = (attributes: Attribute[]): Record<string, unknown> =>
  Object.fromEntries(attributes.map(({ key, value }) => [key, decoded(value)]));

function receivedLogs({ resourceLogs }: LogsRequest): ReceivedLog[] {
  return resourceLogs.flatMap(({ resource, scopeLogs }) =>
    scopeLogs
      .flatMap(({ logRecords }) => logRecords)
      .map(({ body, attributes, traceId, spanId }) => ({
        resource: decodedAll(resource.attributes),
        body: decoded(body),
        attributes: decodedAll(attributes),
        traceId,
        spanId,
      })),
  );
}
