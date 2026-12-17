export interface Discoverer {
  /** Fixed per class: 'hugging-face-cache', 'ollama', 'disk-walk'… */
  readonly name: string;
  /** Rejects with the signal's reason when it aborts. */
  discover(signal: AbortSignal): AsyncIterable<Finding>;
}

export type Finding = Stored | Served | DiscoveryProblem;

/** Ollama's layer media types, mmproj, and the LFM2.5-Audio bundle (glossary, "Role"). */
export type Role = 'model' | 'projector' | 'adapter' | 'tokenizer' | 'vocoder';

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

/** `unreported`: the server's list gives no state, as oMLX's, or one outside the others. */
export type Status =
  'loaded' | 'loading' | 'unloaded' | 'sleeping' | 'failed' | 'unreported';

export type Runs =
  | { readonly kind: 'file'; readonly path: string }
  /** A model folder, as an oMLX id: the model one of whose files lies in it. */
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'stored'; readonly source: string; readonly id: string }
  | { readonly kind: 'unknown' };

export interface Served {
  readonly kind: 'served';
  readonly source: string;
  /** 'http://127.0.0.1:9931' */
  readonly origin: string;
  readonly name: string;
  readonly status: Status;
  readonly runs: Runs;
}

export type DiscoveryProblem =
  | {
      readonly kind: 'folder-blocked';
      readonly discoverer: string;
      readonly path: string;
      /** Since its last progress. */
      readonly seconds: number;
    }
  | {
      readonly kind: 'folder-unreadable';
      readonly discoverer: string;
      readonly path: string;
      readonly code: 'EACCES' | 'EPERM' | 'EDEADLK';
    }
  | {
      /** A file that may be a model refused the `stat` that tells whether it is one. */
      readonly kind: 'file-unreadable';
      readonly discoverer: string;
      readonly path: string;
      readonly code: 'EACCES' | 'EPERM' | 'EDEADLK';
    }
  | {
      /** macOS: EPERM from TCC or SIP, on a folder or a file. */
      readonly kind: 'folder-protected';
      readonly discoverer: string;
      readonly path: string;
      /** The sentence of @zukhruf/tcc FullDiskAccess.remedy. */
      readonly remedy: string;
    }
  | {
      /** `mdutil -s` says that Spotlight does not index the volume of the home folder, so `mdfind` would find nothing. */
      readonly kind: 'spotlight-off';
      readonly discoverer: string;
      /** The mount point, as `mdutil -s` names it: '/System/Volumes/Data'. */
      readonly volume: string;
    }
  | {
      readonly kind: 'server-unreachable';
      readonly discoverer: string;
      readonly origin: string;
      /** 'ECONNREFUSED', 'ECONNRESET', 'TimeoutError'… */
      readonly code: string;
    };
