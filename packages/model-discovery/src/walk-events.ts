import { z } from 'zod';

/** Why a folder or a file refused its read (`Refusal` of `folder-problem.ts`). */
const refusalCode = z.enum(['EACCES', 'EPERM', 'EDEADLK']);

/** One JSON line that the walker writes to its stdout. */
export const walkEvent = z.discriminatedUnion('type', [
  /** The walker opens the folder. */
  z.object({ type: z.literal('start'), path: z.string() }),
  /** A step of the open folder ended one fs call; at most once a second per folder. */
  z.object({ type: z.literal('progress'), path: z.string() }),
  /** The walker is done with the folder, whatever came of it. */
  z.object({ type: z.literal('done'), path: z.string() }),
  /** What `readFolder` found in the folder. */
  z.object({
    type: z.literal('listed'),
    path: z.string(),
    candidates: z.array(z.string()),
    configured: z.boolean(),
    onlyFolders: z.boolean(),
    unreadable: z.array(z.object({ path: z.string(), code: refusalCode })),
  }),
  /** The folder refused its read; the walker reads nothing under it. */
  z.object({
    type: z.literal('refused'),
    path: z.string(),
    code: refusalCode,
  }),
]);

export type WalkEvent = z.infer<typeof walkEvent>;
