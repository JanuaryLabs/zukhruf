import { readFileSync } from 'node:fs';

import { getStaticJSONValue, parseJSON } from 'jsonc-eslint-parser';

import { isRecord } from '../unknown-values.ts';

/** The codes of a read whose path names nothing: no entry there, or a file on the way. */
const NOTHING_THERE = new Set(['ENOENT', 'ENOTDIR']);

/** The text of the file at `path`; `undefined` when there is none. */
export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (isRecord(error) && NOTHING_THERE.has(String(error['code']))) {
      return undefined;
    }
    throw error;
  }
}

/**
 * The JSON file at `path`, comments allowed, as TypeScript reads a tsconfig and
 * Nx reads nx.json; `undefined` when there is none.
 */
export function readJsonc(path: string): unknown {
  const text = readText(path);
  return text === undefined ? undefined : getStaticJSONValue(parseJSON(text));
}
