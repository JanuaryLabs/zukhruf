import { z } from 'zod';

import { type Clock, ErrGroup, timeout } from '@zukhruf/async';
import { isErrno } from '@zukhruf/fs';

import { type Endpoint, origins } from './endpoint.ts';
import type {
  Discoverer,
  DiscoveryProblem,
  Finding,
  Runs,
  Served,
} from './finding.ts';

const programs: ReadonlySet<string> = new Set(['llama', 'llama-server']);

/** How long one request to a server waits on the discoverer's clock (today's `servers.ts:154`). */
const wait = 2000;

/** The codes of a server that refused, reset or closed the connection. */
const unreachable = ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'];

const modelList = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      status: z
        .object({
          value: z
            .enum(['loaded', 'loading', 'unloaded', 'sleeping'])
            .or(z.string().transform(() => 'unreported' as const)),
          args: z.array(z.string()).optional(),
          preset: z.string().optional(),
          failed: z.boolean().optional(),
        })
        .optional(),
    }),
  ),
});

type Entry = z.infer<typeof modelList>['data'][number];
type Unreachable = Extract<DiscoveryProblem, { kind: 'server-unreachable' }>;

interface Listed {
  readonly kind: 'listed';
  readonly origin: string;
  readonly list: z.infer<typeof modelList>;
}

/**
 * The served models of a llama.cpp router or llama-server, from GET
 * `/v1/models` of each server that the endpoint names, at once, each within
 * 2 s on the clock. A server that refuses, resets, closes or stays silent is
 * a `server-unreachable` problem; an answer that is not HTTP, not a 2xx, not
 * JSON or not a model list lists nothing.
 */
export class LlamaCppRouter implements Discoverer {
  readonly name = 'llama-cpp-router';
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
      for (const entry of answer.list.data) yield served(entry, answer.origin);
    }
  }

  /**
   * GET `/v1/models` of `origin` within 2 s on the clock: the list it gave, a
   * `server-unreachable` problem, or nothing for an answer that is no model
   * list. Rejects with the signal's reason when it aborts. Copied as
   * `Omlx#ask` (docs/copied-code.md).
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

function served(entry: Entry, origin: string): Served {
  return {
    kind: 'served',
    source: 'llama.cpp',
    origin,
    name: entry.id,
    // A llama-server with one model gives no status: it serves that model.
    status:
      entry.status?.failed === true
        ? 'failed'
        : (entry.status?.value ?? 'loaded'),
    runs: runs(entry),
  };
}

/** `--model <path>` or `-m <path>` in its arguments, then `model = <path>` in its preset, then an id that is a path. */
function runs({ id, status }: Entry): Runs {
  const args = status?.args ?? [];
  const flag = args.findIndex((arg) => arg === '--model' || arg === '-m');
  const argument = flag === -1 ? undefined : args[flag + 1];
  if (argument !== undefined) return { kind: 'file', path: argument };
  const preset = /^\s*model\s*=\s*(?<path>.+?)\s*$/m.exec(status?.preset ?? '')
    ?.groups?.['path'];
  if (preset !== undefined) return { kind: 'file', path: preset };
  // A llama-server with one model and no alias names the model by its path.
  return id.startsWith('/') ? { kind: 'file', path: id } : { kind: 'unknown' };
}
