import { z } from 'zod';

import type { Clock } from '@zukhruf/async';

import type { Endpoint } from './endpoint.ts';
import type { Discoverer, Finding, Served } from './finding.ts';
import { getJson, servedFindings } from './server-lists.ts';

const programs: ReadonlySet<string> = new Set(['omlx']);

const modelList = z.object({ data: z.array(z.object({ id: z.string() })) });

/**
 * The served models of an oMLX server, from GET `/v1/models` of each server
 * that the endpoint names (`servedFindings`).
 */
export class Omlx implements Discoverer {
  readonly name = 'omlx';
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
        served: (list, origin) => list.data.map(({ id }) => served(id, origin)),
      },
      signal,
    );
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
