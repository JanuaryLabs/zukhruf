import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import { z } from 'zod';

import type { Clock } from '@zukhruf/async';
import { durableWrite, isErrno } from '@zukhruf/fs';

import type { Attempt, Starting } from './attempt.ts';

// provider and model are the route's when it was asked: the sending that
// finds the entry can have another route in that place.
const start = z.object({
  route: z.int().nonnegative(),
  provider: z.string(),
  model: z.string(),
  ids: z.array(z.string()).min(1),
  sha256: z.string(),
  startedAt: z.string(),
});

// A file saved before ADR 0013 has none of the three beside its batch.
const started = start
  .partial({ provider: true, model: true, startedAt: true })
  .extend({
    batch: z.object({
      version: z.literal(2),
      id: z.string(),
      provider: z.string(),
    }),
  });

const saved = z.object({
  attempts: z.array(
    z.union([
      started.extend({ stalledAt: z.string() }).strict(),
      started.strict(),
      start.strict(),
    ]),
  ),
});

export type SavedEntry = z.infer<typeof saved>['attempts'][number];

// The file that holds every attempt of a send, and the start that its
// provider is asked for before anyone knows whether a batch exists: an entry
// with no batch (ADR 0013). Each save reaches the disk before it returns.
export class Reference {
  readonly path: string;
  readonly #clock: Clock;

  constructor(path: string, clock: Clock) {
    this.path = path;
    this.#clock = clock;
  }

  // No entry when there is no file. A person who deletes the only entry of an
  // unknown start can leave a file with none, which reads the same.
  async read(): Promise<readonly SavedEntry[]> {
    try {
      return saved.parse(JSON.parse(await readFile(this.path, 'utf8')))
        .attempts;
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
  }

  async save(attempts: readonly Attempt[], starting?: Starting): Promise<void> {
    const entries: SavedEntry[] = attempts.map((attempt) => ({
      ...entry(attempt.sent),
      batch: attempt.sent.batch,
      ...(attempt.sent.startedAt === undefined
        ? {}
        : { startedAt: attempt.sent.startedAt }),
      ...(attempt.state === 'stalled' ? { stalledAt: attempt.at } : {}),
    }));
    if (starting !== undefined)
      entries.push({ ...entry(starting), startedAt: starting.startedAt });
    // A saved send holds one entry or more.
    if (entries.length === 0) return this.delete();
    await mkdir(dirname(this.path), { recursive: true });
    await durableWrite(
      this.path,
      `${JSON.stringify({ attempts: entries }, undefined, 2)}\n`,
      { clock: this.#clock },
    );
  }

  async delete(): Promise<void> {
    await rm(this.path);
  }
}

function entry({
  route,
  index,
  ids,
  sha256,
}: Omit<Starting, 'startedAt'>): Omit<z.infer<typeof start>, 'startedAt'> {
  return {
    route: index,
    provider: route.api.provider,
    model: route.model,
    ids: [...ids],
    sha256,
  };
}
