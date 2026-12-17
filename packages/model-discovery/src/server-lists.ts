import type { z } from 'zod';

import { type Clock, ErrGroup, timeout } from '@zukhruf/async';
import { isErrno } from '@zukhruf/fs';

import { type Endpoint, origins } from './endpoint.ts';
import type { DiscoveryProblem, Served } from './finding.ts';

/** How long one request to a server waits on the discoverer's clock (today's `servers.ts:154`). */
const wait = 2000;

/** The codes of a server that refused, reset or closed the connection. */
const unreachable = ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'];

export type Unreachable = Extract<
  DiscoveryProblem,
  { kind: 'server-unreachable' }
>;

/** The list that the server at `origin` gave. */
interface Listed<T> {
  readonly kind: 'listed';
  readonly origin: string;
  readonly list: T;
}

/** How a served discoverer asks its servers for their model lists. */
export interface ServerLists<T> {
  /** The discoverer's name, for its problems. */
  readonly discoverer: string;
  readonly endpoint: Endpoint;
  /** The programs whose listeners a `listening` endpoint asks. */
  readonly programs: ReadonlySet<string>;
  readonly clock: Clock;
  readonly schema: z.ZodType<T>;
  /**
   * The JSON body of the list at `origin`, or `undefined` for an answer that
   * is not a 2xx. A fetch with `signal` rejects as `fetch` does.
   */
  readonly request: (origin: string, signal: AbortSignal) => Promise<unknown>;
}

/** How a served discoverer asks its servers, and how one server's list becomes its served findings. */
export interface ServedLists<T> extends ServerLists<T> {
  readonly served: (list: T, origin: string) => Iterable<Served>;
}

/**
 * The served findings of each server that the endpoint names, in the order of
 * the origins, and a `server-unreachable` problem for each server that does
 * not answer (`askServers`).
 */
export async function* servedFindings<T>(
  lists: ServedLists<T>,
  signal: AbortSignal,
): AsyncGenerator<Served | Unreachable> {
  for (const answer of await askServers(lists, signal)) {
    if (answer.kind === 'listed')
      yield* lists.served(answer.list, answer.origin);
    else yield answer;
  }
}

/**
 * The model list of each server that the endpoint names, asked at once, each
 * within 2 s on the clock, in the order of the origins. A server that
 * refuses, resets, closes or stays silent is a `server-unreachable` problem;
 * an answer that is not HTTP, not a 2xx, not JSON or not the schema lists
 * nothing. Any other failure propagates, and an abort rejects with the
 * signal's reason.
 */
async function askServers<T>(
  lists: ServerLists<T>,
  signal: AbortSignal,
): Promise<Array<Listed<T> | Unreachable>> {
  signal.throwIfAborted();
  const answers = await ErrGroup.map(
    await origins(lists.endpoint, lists.programs, signal),
    { limit: Infinity, signal },
    (origin, signal) => ask(lists, origin, signal),
  );
  return answers.filter((answer) => answer !== undefined);
}

async function ask<T>(
  lists: ServerLists<T>,
  origin: string,
  signal: AbortSignal,
): Promise<Listed<T> | Unreachable | undefined> {
  using limit = timeout(wait, { clock: lists.clock });
  let body: unknown;
  try {
    body = await lists.request(origin, AbortSignal.any([signal, limit.signal]));
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SyntaxError) return undefined;
    const { discoverer } = lists;
    if (limit.signal.aborted) {
      return {
        kind: 'server-unreachable',
        discoverer,
        origin,
        code: 'TimeoutError',
      };
    }
    if (!(error instanceof TypeError)) throw error;
    // undici's HTTPParserError: the server answered with bytes that are not HTTP.
    if (Error.isError(error.cause) && error.cause.name === 'HTTPParserError')
      return undefined;
    const code = unreachable.find((each) => isErrno(error.cause, each));
    if (code === undefined) throw error;
    return { kind: 'server-unreachable', discoverer, origin, code };
  }
  if (body === undefined) return undefined;
  const parsed = lists.schema.safeParse(body);
  return parsed.success
    ? { kind: 'listed', origin, list: parsed.data }
    : undefined;
}

/** A GET of `path` at the origin with `fetch`: its JSON body, or `undefined` for an answer that is not a 2xx. */
export function getJson(
  path: string,
): (origin: string, signal: AbortSignal) => Promise<unknown> {
  return async (origin, signal) => {
    const response = await fetch(new URL(path, origin), { signal });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    return response.json();
  };
}
