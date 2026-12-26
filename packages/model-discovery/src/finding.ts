import { z } from 'zod';

export interface Discoverer {
  /** Fixed per class: 'hugging-face-cache', 'ollama', 'disk-walk'… */
  readonly name: string;
  /** Rejects with the signal's reason when it aborts. */
  discover(signal: AbortSignal): AsyncIterable<Finding>;
}

export type Finding = Stored | Served | DiscoveryProblem;

export const role = z.enum([
  'model',
  'projector',
  'adapter',
  'tokenizer',
  'vocoder',
]);

/** Ollama's layer media types, mmproj, and the LFM2.5-Audio bundle (glossary, "Role"). */
export type Role = z.infer<typeof role>;

export interface Part {
  readonly path: string;
  readonly role: Role;
}

export interface Stored {
  readonly kind: 'stored';
  /** The store, by its own name: 'Hugging Face', 'Ollama', 'Hex', 'disk walk'… */
  readonly source: string;
  /** The id in that store: 'org/repo:Q4_K_M', 'llama3.2:latest'. */
  readonly id: string;
  readonly claim: 'owner' | 'loose';
  readonly parts: readonly [Part, ...Part[]];
}

const status = z.enum([
  'loaded',
  'loading',
  'unloaded',
  'sleeping',
  'failed',
  'unreported',
]);

/** `unreported`: the server's list gives no state, as oMLX's, or one outside the others. */
export type Status = z.infer<typeof status>;

const runs = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('file'), path: z.string() }),
    /** A model folder, as an oMLX id: the model one of whose files lies in it. */
    z.object({ kind: z.literal('folder'), path: z.string() }),
    z.object({
      kind: z.literal('stored'),
      source: z.string(),
      id: z.string(),
    }),
    z.object({ kind: z.literal('unknown') }),
  ])
  .readonly();

export type Runs = z.infer<typeof runs>;

export const served = z
  .object({
    kind: z.literal('served'),
    source: z.string(),
    /** 'http://127.0.0.1:9931' */
    origin: z.string(),
    name: z.string(),
    status,
    runs,
  })
  .readonly();

export type Served = z.infer<typeof served>;

/** Why a folder or a file refused its read. */
export const refusalCode = z.enum(['EACCES', 'EPERM', 'EDEADLK']);

/** The problems that only a discoverer finds. */
export const discovererProblem = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('folder-blocked'),
    discoverer: z.string(),
    path: z.string(),
    /** Since its last progress. */
    seconds: z.number(),
  }),
  z.object({
    kind: z.literal('folder-unreadable'),
    discoverer: z.string(),
    path: z.string(),
    code: refusalCode,
  }),
  /** macOS: EPERM from TCC or SIP, on a folder or a file. */
  z.object({
    kind: z.literal('folder-protected'),
    discoverer: z.string(),
    path: z.string(),
    /** The sentence of @zukhruf/tcc FullDiskAccess.remedy. */
    remedy: z.string(),
  }),
  /** `mdutil -s` says that Spotlight does not index the volume of the home folder, so `mdfind` would find nothing. */
  z.object({
    kind: z.literal('spotlight-off'),
    discoverer: z.string(),
    /** The mount point, as `mdutil -s` names it: '/System/Volumes/Data'. */
    volume: z.string(),
  }),
  z.object({
    kind: z.literal('server-unreachable'),
    discoverer: z.string(),
    origin: z.string(),
    /** 'ECONNREFUSED', 'ECONNRESET', 'TimeoutError'… */
    code: z.string(),
  }),
]);

/** A file that may be a model refused the `stat` that tells whether it is one, or the read of its format. */
export const fileUnreadable = z.object({
  kind: z.literal('file-unreadable'),
  /** Absent when the inventory asked for the file, not a discoverer. */
  discoverer: z.string().exactOptional(),
  path: z.string(),
  code: refusalCode,
});

export type DiscoveryProblem = Readonly<
  z.infer<typeof discovererProblem> | Required<z.infer<typeof fileUnreadable>>
>;
