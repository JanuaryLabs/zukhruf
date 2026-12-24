import { hash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

// One labelled report of a set. The answer key holds no publisher text:
// the runner gets the text at run time from source.
const answerRow = z.object({
  id: z.string(),
  // Where the text comes from: the report URL, or a URL of the corpus file
  // with the document in its fragment.
  source: z.string(),
  // Null for a corpus that gives no dates. The runner then gives each
  // report of the set the same publish day.
  publishedAt: z.string().nullable(),
  // The host of the report, where the set has several publishers.
  publisher: z.string().exactOptional(),
  event: z.string(),
  // The annotator was not sure. alternative is the other label.
  ambiguous: z
    .object({ alternative: z.string(), note: z.string() })
    .exactOptional(),
  // The sha256 of the text that the labels and the scores were made with
  // (textHash).
  textSha256: z.string(),
});
export type AnswerRow = z.infer<typeof answerRow>;

// Strict, because the runner writes the file again with the date of the first
// score: a field that is not here would be lost.
const setMetadata = z.strictObject({
  role: z.enum(['training', 'regression', 'exam']),
  // When the labels were frozen, before any design was scored on them.
  frozenAt: z.string(),
  // When a design was first scored on the set. Null for an exam set that
  // was never scored.
  firstScoredAt: z.string().nullable(),
  // The sha256 of the answer key (labelsHash). A label fix changes it, in a
  // commit that gives the reason.
  labelsSha256: z.string(),
  annotator: z.string(),
  boundaryRule: z.string(),
  text: z.enum(['gvc', 'ecbplus', 'hlgd', 'wcep', 'web']),
  source: z.strictObject({
    name: z.string(),
    url: z.string(),
    licence: z.string(),
    attribution: z.string(),
  }),
  weaknesses: z.array(z.string()),
});
export type SetMetadata = z.infer<typeof setMetadata>;
export type TextKind = SetMetadata['text'];

export type EvalSet = {
  readonly name: string;
  readonly folder: string;
  readonly metadata: SetMetadata;
  readonly rows: readonly AnswerRow[];
};

export type Text = { readonly title: string; readonly body: string };

export const SETS_FOLDER = join(import.meta.dirname, 'sets');

export function setNames(): string[] {
  return readdirSync(SETS_FOLDER).toSorted();
}

// The set.json of a set. The runner reads it first, so it does not open the
// answer key of an exam set that it does not score.
export function readMetadata(name: string): SetMetadata {
  return setMetadata.parse(
    JSON.parse(readFileSync(join(SETS_FOLDER, name, 'set.json'), 'utf8')),
  );
}

export function readSet(name: string): EvalSet {
  const folder = join(SETS_FOLDER, name);
  const metadata = readMetadata(name);
  const labels: unknown = JSON.parse(
    readFileSync(join(folder, 'answer-key.json'), 'utf8'),
  );
  const actual = labelsHash(labels);
  if (actual !== metadata.labelsSha256)
    throw new Error(
      `The answer key of ${name} changed (sha256 ${actual}, set.json says ${metadata.labelsSha256}). Write the new sha256 into set.json, and give the reason for the label change in the commit.`,
    );
  return { name, folder, metadata, rows: z.array(answerRow).parse(labels) };
}

// The hash of the labels, not of the file bytes, so a new format of the
// file keeps the hash.
function labelsHash(labels: unknown): string {
  return sha256(JSON.stringify(labels));
}

export function textHash(text: Text): string {
  return sha256(JSON.stringify([text.title, text.body]));
}

export function sha256(data: string | Uint8Array): string {
  return hash('sha256', data);
}
