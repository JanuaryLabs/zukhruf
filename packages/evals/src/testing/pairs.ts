import { z } from 'zod';

/** The schema of a Python dict in a golden file: a list of [key, value] pairs, so its order survives. */
export const pairs = <Value extends z.ZodType>(value: Value) =>
  z.array(z.tuple([z.string(), value]));
