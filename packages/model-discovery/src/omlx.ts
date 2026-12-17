import { z } from 'zod';

import { type Clock, ErrGroup, timeout } from '@zukhruf/async';
import { isErrno } from '@zukhruf/fs';

import { type Endpoint, origins } from './endpoint.ts';
import type {
  Discoverer,
  DiscoveryProblem,
  Finding,
  Served,
} from './finding.ts';

const programs: ReadonlySet<string> = new Set(['omlx']);

/** How long one request to a server waits on the discoverer's clock (today's `servers.ts:154`). */
const wait = 2000;

/** The codes of a server that refused, reset or closed the connection. */
const unreachable = ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'];

const modelList = z.object({ data: z.array(z.object({ id: z.string() })) });

type Unreachable = Extract<DiscoveryProblem, { kind: 'server-unreachable' }>;

interface Listed {
  readonly kind: 'listed';
  readonly origin: string;
  readonly list: z.infer<typeof modelList>;
}

/**
 * The served models of an oMLX server, from GET `/v1/models` of each server
 * that the endpoint names, at once, each within 2 s on the clock. A server
 * that refuses, resets, closes or stays silent is a `server-unreachable`
 * problem; an answer that is not HTTP, not a 2xx, not JSON or not a model
 * list lists nothing.
 */
export class Omlx implements Discoverer {
  readonly name = 'omlx';
  readonly #input: { readonly endpoint: Endpoint; readonly clock: Clock };

  constructor(input: { readonly endpoint: Endpoint; readonly clock: Clock }) {
    this.#input = input;
  }

  async *discover(signal: AbortSignal): AsyncGenerator<Finding> {
    signal.throwIfAborted();
    const answers = await ErrGroup.map(
      await origins(this.#input.endpoint, programs, signal),
      { limit: Infinity, signal },
      (origin, signal) => this.#ask(origin, signal),
    );
    for (const answer of answers) {
      if (answer?.kind !== 'listed') {
        if (answer !== undefined) yield answer;
        continue;
      }
      for (const { id } of answer.list.data) yield served(id, answer.origin);
    }
  }

  /**
   * GET `/v1/models` of `origin` within 2 s on the clock: the list it gave, a
   * `server-unreachable` problem, or nothing for an answer that is no model
   * list. Rejects with the signal's reason when it aborts. A copy of
   * `LlamaCppRouter#ask` (docs/copied-code.md).
   */
  async #ask(
    origin: string,
    signal: AbortSignal,
  ): Promise<Listed | Unreachable | undefined> {
    using limit = timeout(wait, { clock: this.#input.clock });
    let body: unknown;
    try {
      const response = await fetch(new URL('/v1/models', origin), {
        signal: AbortSignal.any([signal, limit.signal]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      body = await response.json();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SyntaxError) return undefined;
      const discoverer = this.name;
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
    const parsed = modelList.safeParse(body);
    return parsed.success
      ? { kind: 'listed', origin, list: parsed.data }
      : undefined;
  }
}

function served(id: string, origin: string): Served {
  return {
    kind: 'served',
    source: 'oMLX',
    origin,
    name: id,
    // oMLX's list gives no state of a model.
    status: 'unreported',
    // An oMLX id that is a path names the model's folder.
    runs: id.startsWith('/')
      ? { kind: 'folder', path: id }
      : { kind: 'unknown' },
  };
}
