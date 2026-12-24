import { z } from 'zod';

import type { Clock } from '@zukhruf/async';

import type { Endpoint } from './endpoint.ts';
import type { Discoverer, Finding, Runs, Served } from './finding.ts';
import { getJson, servedFindings } from './server-lists.ts';

const programs: ReadonlySet<string> = new Set(['llama', 'llama-server']);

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

/**
 * The served models of a llama.cpp router or llama-server, from GET
 * `/v1/models` of each server that the endpoint names (`servedFindings`).
 */
export class LlamaCppRouter implements Discoverer {
  readonly name = 'llama-cpp-router';
  readonly #input: { readonly endpoint: Endpoint; readonly clock: Clock };

  constructor(input: { readonly endpoint: Endpoint; readonly clock: Clock }) {
    this.#input = input;
  }

  discover(signal: AbortSignal): AsyncGenerator<Finding> {
    return servedFindings(
      {
        ...this.#input,
        discoverer: this.name,
        programs,
        schema: modelList,
        request: getJson('/v1/models'),
        served: (list, origin) =>
          list.data.map((entry) => served(entry, origin)),
      },
      signal,
    );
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
  const preset = /^\s*model\s*=[ \t]*(?<path>\S.*)$/m
    .exec(status?.preset ?? '')
    ?.groups?.['path']?.trimEnd();
  if (preset !== undefined) return { kind: 'file', path: preset };
  // A llama-server with one model and no alias names the model by its path.
  return id.startsWith('/') ? { kind: 'file', path: id } : { kind: 'unknown' };
}
