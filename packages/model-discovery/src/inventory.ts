import { z } from 'zod';

import { discovererProblem, fileUnreadable, role, served } from './finding.ts';

const format = z.enum([
  'gguf',
  'ggml',
  'safetensors',
  'onnx',
  'pytorch',
  'tflite',
  'litertlm',
  'keras',
  'coreml',
]);

export type Format = z.infer<typeof format>;

const otherFile = z.object({
  /** As the first name names it: owners first, then by source and id. */
  path: z.string(),
  /** For display; the identity is (dev, ino). */
  realPath: z.string(),
  role,
  format: format.exclude(['gguf']),
  /** A Core ML folder: the bytes of everything in it. */
  bytes: z.number(),
});

const ggufFile = otherFile.extend({
  format: z.literal('gguf'),
  /** general.architecture */
  architecture: z.string(),
  /** From general.file_type: 'Q4_K_M'; absent when the file does not say. */
  quantization: z.string().exactOptional(),
  /** general.name: 'Parakeet Arabic'; absent when the file does not say. */
  name: z.string().exactOptional(),
});

const modelFile = z
  .discriminatedUnion('format', [ggufFile, otherFile])
  .readonly();

export type GgufFile = Readonly<z.infer<typeof ggufFile>>;
export type OtherFile = Readonly<z.infer<typeof otherFile>>;
export type ModelFileBase = Omit<OtherFile, 'format'>;
export type ModelFile = z.infer<typeof modelFile>;

const name = z
  .object({
    source: z.string(),
    id: z.string(),
    claim: z.enum(['owner', 'loose']),
  })
  .readonly();

export type Name = z.infer<typeof name>;

const model = z
  .object({
    names: z.tuple([name], name).readonly(),
    files: z.tuple([modelFile], modelFile).readonly(),
    bytes: z.number(),
    /** Each Served whose runs names a file of this model, a folder that holds one, or a name of it. */
    servedBy: z.array(served).readonly(),
  })
  .readonly();

export type Model = z.infer<typeof model>;

const ggufUnparsed = z.object({
  kind: z.literal('gguf-unparsed'),
  path: z.string(),
  /**
   * The message of @huggingface/gguf, which gives no code, or the
   * package's own 'general.architecture is missing from the header'.
   */
  message: z.string(),
});

/** Its runs names a file, a folder or a stored name that no model has. */
const runsUnresolved = z.object({
  kind: z.literal('runs-unresolved'),
  served,
});

// One union by `kind`: a union of the two problem types would name no field in
// its error, and would drop a `discoverer` that is no string.
const problem = z
  .discriminatedUnion('kind', [
    discovererProblem,
    fileUnreadable,
    ggufUnparsed,
    runsUnresolved,
  ])
  .readonly();

export type InventoryProblem = Readonly<
  | Omit<z.infer<typeof fileUnreadable>, 'discoverer'>
  | z.infer<typeof ggufUnparsed>
  | z.infer<typeof runsUnresolved>
>;

/** A `DiscoveryProblem` or an `InventoryProblem`. */
export type Problem = z.infer<typeof problem>;

/**
 * An inventory as JSON carries it from one process to another. The keys are in
 * the order that `ModelInventory` writes them, so what it reads prints as it
 * came. It drops a key that it does not know and refuses a value outside a
 * closed set, such as a new `kind` of problem.
 */
export const inventory = z.object({
  models: z.array(model).readonly(),
  /** Served models whose runs is unknown. */
  unattached: z.array(served).readonly(),
  problems: z.array(problem).readonly(),
});

export type Inventory = Readonly<z.infer<typeof inventory>>;
