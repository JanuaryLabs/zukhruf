// A stage threw, or did not write a declared output. The run stops there:
// the lock keeps the stages before it, and this stage keeps its old entry.
export class StageFailedError extends Error {
  readonly stage: string;

  constructor(stage: string, options: { readonly cause: unknown }) {
    super(`The stage "${stage}" failed`, options);
    this.name = 'StageFailedError';
    this.stage = stage;
  }
}
