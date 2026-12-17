import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { Ollama as OllamaClient } from 'ollama';
import { z } from 'zod';

import type { Clock } from '@zukhruf/async';
import { isErrno } from '@zukhruf/fs';

import type { Endpoint } from './endpoint.ts';
import type {
  Discoverer,
  Finding,
  Part,
  Role,
  Served,
  Stored,
} from './finding.ts';
import { folderProblem } from './folder-problem.ts';
import { readGlob } from './folder-tree.ts';
import { servedFindings } from './server-lists.ts';

const programs: ReadonlySet<string> = new Set(['ollama']);

const source = 'Ollama';

const manifest = z.object({
  layers: z.array(z.object({ mediaType: z.string(), digest: z.string() })),
});

/** The layer media types that name a part, in the order of the parts. */
const roles: ReadonlyArray<readonly [string, Role]> = [
  ['application/vnd.ollama.image.model', 'model'],
  ['application/vnd.ollama.image.projector', 'projector'],
  ['application/vnd.ollama.image.adapter', 'adapter'],
];

/** GET `/api/ps`: the models that the server has loaded. */
const running = z.object({ models: z.array(z.object({ name: z.string() })) });

/** An answer that is not a 2xx: it lists nothing, and npm `ollama` never sees it. */
class NotListed extends Error {}

/**
 * The models of one Ollama: stored from the manifests of `modelsDir`, as
 * Ollama globs them (each file four folders below `manifests/`, read with
 * `readGlob` so a folder that refuses its read is a problem), and served from `ps()` of npm
 * `ollama` at each server that the endpoint names (`servedFindings`).
 */
export class Ollama implements Discoverer {
  readonly name = 'ollama';
  readonly #input: {
    readonly modelsDir: string;
    readonly endpoint: Endpoint;
    readonly clock: Clock;
  };

  constructor(input: {
    readonly modelsDir: string;
    readonly endpoint: Endpoint;
    readonly clock: Clock;
  }) {
    this.#input = input;
  }

  async *discover(signal: AbortSignal): AsyncGenerator<Finding> {
    signal.throwIfAborted();
    yield* this.#stored(signal);
    yield* servedFindings(
      {
        discoverer: this.name,
        endpoint: this.#input.endpoint,
        programs,
        clock: this.#input.clock,
        schema: running,
        request: ps,
        served: (list, origin) =>
          list.models.map(({ name }): Served => ({
            kind: 'served',
            source,
            origin,
            name,
            // ps lists the models that the server holds in memory.
            status: 'loaded',
            runs: { kind: 'stored', source, id: name },
          })),
      },
      signal,
    );
  }

  async *#stored(signal: AbortSignal): AsyncGenerator<Finding> {
    const { modelsDir } = this.#input;
    const manifests = await readGlob(
      modelsDir,
      'manifests/*/*/*/*',
      this.name,
      signal,
    );
    yield* manifests.problems;
    for (const path of manifests.matches) {
      signal.throwIfAborted();
      let text;
      try {
        text = await readFile(path, 'utf8');
      } catch (error) {
        // A folder at the manifest's depth is no manifest.
        if (isErrno(error, 'EISDIR')) continue;
        const problem = folderProblem(error, this.name, path);
        if (problem !== undefined) yield problem;
        continue;
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      const parsed = manifest.safeParse(json);
      if (!parsed.success) continue;
      const parts = roles.flatMap(([mediaType, role]) =>
        parsed.data.layers
          .filter((layer) => layer.mediaType === mediaType)
          .map((layer): Part => ({
            path: join(modelsDir, 'blobs', layer.digest.replace(':', '-')),
            role,
          })),
      );
      const [first, ...rest] = parts;
      if (first === undefined) continue;
      const stored: Stored = {
        kind: 'stored',
        source,
        id: ollamaName(relative(modelsDir, path)),
        claim: 'owner',
        parts: [first, ...rest],
      };
      yield stored;
    }
  }
}

/** `ps()` of npm `ollama` at `origin`, its fetch bound to `signal`. */
async function ps(origin: string, signal: AbortSignal): Promise<unknown> {
  const client = new OllamaClient({
    host: origin,
    fetch: async (input, init) => {
      const response = await fetch(input, { ...init, signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw new NotListed();
      }
      return response;
    },
  });
  try {
    return await client.ps();
  } catch (error) {
    if (error instanceof NotListed) return undefined;
    throw error;
  }
}

/** The name `ollama list` shows: the default registry and the `library` namespace are left out. */
function ollamaName(manifestPath: string): string {
  const [, registry, namespace, model, tag] = manifestPath.split(sep);
  return `${repository(registry, namespace, model)}:${tag}`;
}

function repository(
  registry: string | undefined,
  namespace: string | undefined,
  model: string | undefined,
): string {
  if (registry !== 'registry.ollama.ai')
    return `${registry}/${namespace}/${model}`;
  if (namespace === 'library') return `${model}`;
  return `${namespace}/${model}`;
}
