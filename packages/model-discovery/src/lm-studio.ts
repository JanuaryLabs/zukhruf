import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { z } from 'zod';

import type { Clock } from '@zukhruf/async';

import type { Endpoint } from './endpoint.ts';
import type { Discoverer, Finding, Served } from './finding.ts';
import { type FolderProblem, folderProblem } from './folder-problem.ts';
import { readTree } from './folder-tree.ts';
import { quantizations } from './quantizations.ts';
import { getJson, servedFindings } from './server-lists.ts';

const programs: ReadonlySet<string> = new Set(['lm studio', 'lms']);

const source = 'LM Studio';

/** GET `/api/v0/models`: each downloaded model, with `state` `loaded` or `not-loaded`. */
const modelList = z.object({
  data: z.array(z.object({ id: z.string(), state: z.string() })),
});

/**
 * The models of LM Studio: stored from each `<publisher>/<repo>/` folder of
 * `modelsDir`, a model per GGUF quantization, and served from GET `/api/v0/models` of each server that the
 * endpoint names (`servedFindings`), not through `@lmstudio/sdk` (ADR 0007).
 */
export class LmStudio implements Discoverer {
  readonly name = 'lm-studio';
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
    const ids = new Set<string>();
    for await (const finding of this.#stored(signal)) {
      if (finding.kind === 'stored') ids.add(finding.id);
      yield finding;
    }
    yield* servedFindings(
      {
        discoverer: this.name,
        endpoint: this.#input.endpoint,
        programs,
        clock: this.#input.clock,
        schema: modelList,
        request: getJson('/api/v0/models'),
        // A model that is not loaded is only stored (ADR 0007).
        served: (list, origin) =>
          list.data
            .filter(({ state }) => state === 'loaded')
            .map(({ id }): Served => ({
              kind: 'served',
              source,
              origin,
              name: id,
              status: 'loaded',
              runs: ids.has(id)
                ? { kind: 'stored', source, id }
                : { kind: 'unknown' },
            })),
      },
      signal,
    );
  }

  /** The models of each `<publisher>/<repo>/` folder, of its model files at any depth, grouped by GGUF quantization as a Hugging Face revision is (`quantizations`). */
  async *#stored(signal: AbortSignal): AsyncGenerator<Finding> {
    const publishers = await this.#folders(this.#input.modelsDir);
    yield* publishers.problems;
    for (const publisher of publishers.folders) {
      const repos = await this.#folders(publisher);
      yield* repos.problems;
      for (const repo of repos.folders) {
        const tree = await readTree(repo, this.name, signal);
        yield* tree.problems;
        yield* quantizations(
          source,
          `${basename(publisher)}/${basename(repo)}`,
          tree.candidates,
        );
      }
    }
  }

  /** The folders in `folder`, by name, or the problem of its read. */
  async #folders(
    folder: string,
  ): Promise<{ folders: string[]; problems: FolderProblem[] }> {
    try {
      const folders = (await readdir(folder, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .toSorted()
        .map((name) => join(folder, name));
      return { folders, problems: [] };
    } catch (error) {
      const problem = folderProblem(error, this.name, folder);
      return { folders: [], problems: problem === undefined ? [] : [problem] };
    }
  }
}
