// A target names no stage of the pipeline. A command line answers it as a
// usage error, with the names it knows.
export class UnknownTargetError extends Error {
  readonly target: string;
  readonly known: readonly string[];

  constructor(target: string, known: readonly string[]) {
    super(
      `No stage is named "${target}"; the stages are ${known.map((name) => `"${name}"`).join(', ')}`,
    );
    this.name = 'UnknownTargetError';
    this.target = target;
    this.known = known;
  }
}
