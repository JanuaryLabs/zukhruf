import { hash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

// The label of an article for a profile: true is relevant, null is
// ambiguous (the annotator gave an alternative), and no label is not
// relevant.
const label = z.union([z.literal(true), z.null()]);
export type Label = z.infer<typeof label>;

// One article of a set. The answer key holds no publisher text: the texts
// and the vectors are in the cache (README.md, "Cache").
const article = z.object({
  q: z.number(),
  id: z.string(),
  publishedAt: z.coerce.date(),
});
export type Article = z.infer<typeof article>;

const setMetadata = z.object({
  role: z.enum(['training', 'regression', 'exam']),
  // When the labels were frozen, before any design was scored on them.
  frozenAt: z.string(),
  // When a design was first scored on the set. Null for an exam set that
  // was never scored.
  firstScoredAt: z.string().nullable(),
  // The sha256 of the bytes of each label file. The files are copies of the
  // frozen research files, so the hashes are the hashes of the research.
  labelsSha256: z.record(z.string(), z.string()),
  annotator: z.string(),
  // The first publish day of a slice of the reader's feed. The first 14 days
  // are its teaching window (round 6).
  sliceStart: z.string().exactOptional(),
  source: z.string(),
  weaknesses: z.array(z.string()),
});
export type SetMetadata = z.infer<typeof setMetadata>;

// A row of biology-labels.json, and a row of each other label file.
const biologyRow = z.object({
  id: z.string(),
  relevant: z.boolean().nullable(),
});
const labelRow = z.object({
  q: z.union([z.number(), z.string()]),
  labels: z.record(z.string(), label),
});

export type EvalSet = {
  readonly name: string;
  readonly metadata: SetMetadata;
  // The articles in the order of their queue numbers (q).
  readonly articles: readonly Article[];
  // The labels of each article, in the order of the articles.
  readonly labels: readonly Readonly<Record<string, Label>>[];
};

export const EVAL_FOLDER = import.meta.dirname;
export const SETS_FOLDER = join(EVAL_FOLDER, 'sets');

export function setNames(): string[] {
  return readdirSync(SETS_FOLDER).toSorted();
}

// The set.json of a set. The runner reads it first, so it does not open the
// labels of an exam set that it does not score.
export function readMetadata(name: string): SetMetadata {
  return setMetadata.parse(
    JSON.parse(readFileSync(join(SETS_FOLDER, name, 'set.json'), 'utf8')),
  );
}

export function readArticles(name: string): Article[] {
  return z
    .array(article)
    .parse(
      JSON.parse(
        readFileSync(join(SETS_FOLDER, name, 'articles.json'), 'utf8'),
      ),
    );
}

// The labels of the articles of a set, as its label files fill them.
class ArticleLabels {
  readonly #articles: readonly Article[];
  readonly #byQ: Map<number, Record<string, Label>>;

  constructor(articles: readonly Article[]) {
    this.#articles = articles;
    this.#byQ = new Map(articles.map(({ q }) => [q, {}]));
  }

  // The labels in the order of the articles.
  get rows(): Readonly<Record<string, Label>>[] {
    return this.#articles.map(({ q }) => this.#byQ.get(q) ?? {});
  }

  // Adds the labels of one article from a label file. An article that
  // articles.json does not hold fails.
  add(
    q: number | undefined,
    file: string,
    labels: Readonly<Record<string, Label>>,
  ): void {
    const row = q === undefined ? undefined : this.#byQ.get(q);
    if (row === undefined)
      throw new Error(
        `${file} labels an article that articles.json does not hold.`,
      );
    Object.assign(row, labels);
  }
}

export function readSet(name: string): EvalSet {
  const metadata = readMetadata(name);
  const files = Object.fromEntries(
    Object.entries(metadata.labelsSha256).map(([file, expected]) => {
      const bytes = readFileSync(join(SETS_FOLDER, name, file));
      const actual = sha256(bytes);
      if (actual !== expected)
        throw new Error(
          `The labels ${name}/${file} changed (sha256 ${actual}, set.json says ${expected}). Write the new sha256 into set.json, and give the reason for the label change in the commit.`,
        );
      return [file, bytes.toString('utf8')];
    }),
  );
  const articles = readArticles(name);
  const labels = new ArticleLabels(articles);
  for (const [file, text] of Object.entries(files)) {
    if (file === 'biology-labels.json') {
      const ids = new Map(articles.map(({ q, id }) => [id, q]));
      for (const row of z.array(biologyRow).parse(JSON.parse(text)))
        if (row.relevant !== false)
          labels.add(ids.get(row.id), file, { biology: row.relevant });
      continue;
    }
    const rows = file.endsWith('.jsonl')
      ? text
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => labelRow.parse(JSON.parse(line)))
      : z.array(labelRow).parse(JSON.parse(text));
    for (const row of rows) labels.add(Number(row.q), file, row.labels);
  }
  return {
    name,
    metadata,
    articles,
    labels: labels.rows,
  };
}

export function sha256(data: string | Uint8Array): string {
  return hash('sha256', data);
}
