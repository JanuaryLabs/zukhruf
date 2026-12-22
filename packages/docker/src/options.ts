export interface CancelOptions {
  /** Cancels the wait for the engine. */
  signal?: AbortSignal;
}

/** The options of a call that sends requests to the engine. */
export interface RequestOptions extends CancelOptions {
  /** With false, the call does not keep the process running. */
  ref?: boolean;
}

/** The filters of a list or of the events, as the Engine API takes them. */
export type Filters = Record<string, string[]>;
