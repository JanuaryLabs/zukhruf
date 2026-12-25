import type { DiscoveryProblem, Role, Served } from './finding.ts';

export type Format =
  | 'gguf'
  | 'ggml'
  | 'safetensors'
  | 'onnx'
  | 'pytorch'
  | 'tflite'
  | 'litertlm'
  | 'keras'
  | 'coreml';

export interface ModelFileBase {
  /** As the first name names it: owners first, then by source and id. */
  readonly path: string;
  /** For display; the identity is (dev, ino). */
  readonly realPath: string;
  readonly role: Role;
  /** A Core ML folder: the bytes of everything in it. */
  readonly bytes: number;
}
export interface GgufFile extends ModelFileBase {
  readonly format: 'gguf';
  /** general.architecture */
  readonly architecture: string;
  /** From general.file_type: 'Q4_K_M'; absent when the file does not say. */
  readonly quantization?: string;
  /** general.name: 'Parakeet Arabic'; absent when the file does not say. */
  readonly name?: string;
}
export interface OtherFile extends ModelFileBase {
  readonly format: Exclude<Format, 'gguf'>;
}
export type ModelFile = GgufFile | OtherFile;

export interface Name {
  readonly source: string;
  readonly id: string;
  readonly claim: 'owner' | 'loose';
}

export interface Model {
  readonly names: readonly [Name, ...Name[]];
  readonly files: readonly [ModelFile, ...ModelFile[]];
  readonly bytes: number;
  /** Each Served whose runs names a file of this model, a folder that holds one, or a name of it. */
  readonly servedBy: readonly Served[];
}

export type InventoryProblem =
  | {
      readonly kind: 'file-unreadable';
      readonly path: string;
      readonly code: 'EACCES' | 'EPERM' | 'EDEADLK';
    }
  | {
      readonly kind: 'gguf-unparsed';
      readonly path: string;
      /**
       * The message of @huggingface/gguf, which gives no code, or the
       * package's own 'general.architecture is missing from the header'.
       */
      readonly message: string;
    }
  | {
      /** Its runs names a file, a folder or a stored name that no model has. */
      readonly kind: 'runs-unresolved';
      readonly served: Served;
    };

export type Problem = DiscoveryProblem | InventoryProblem;

export interface Inventory {
  readonly models: readonly Model[];
  /** Served models whose runs is unknown. */
  readonly unattached: readonly Served[];
  readonly problems: readonly Problem[];
}
