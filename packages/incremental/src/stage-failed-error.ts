// A stage threw, or did not write a declared output. The lock keeps its old
// entry, and the failure policy of the run says which stages still run.
export class StageFailedError extends Error {
  readonly stage: string;

  constructor(stage: string, options: { readonly cause: unknown }) {
    super(`The stage "${stage}" failed`, options);
    this.name = 'StageFailedError';
    this.stage = stage;
  }
}
