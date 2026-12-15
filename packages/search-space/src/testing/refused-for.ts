import { SearchSpaceError } from '../space.ts';

/** An `assert.throws` check: a `SearchSpaceError` whose message names every word. */
export const refusedFor =
  (...words: string[]) =>
  (error: unknown) =>
    error instanceof SearchSpaceError &&
    words.every((word) => error.message.includes(word));
