/**
 * The postprocessors of a `PostprocessingRetriever` dropped passages inside
 * its rank window, such as a `Collapse` of one source that fills the window,
 * and left fewer than the call gives, while the retriever filled the window,
 * so more matches can lie past it (#6863). A larger `rankWindowSize` reads
 * past them; for stored passages, field collapsing in the engine retriever
 * counts groups in its SQL and needs no window (ADR 0028).
 */
export class RankWindowTooSmallError extends Error {
  override readonly name = 'RankWindowTooSmallError';
  /**
   * The passages the call gives: the smaller of its `topK` and every `topK`
   * that a postprocessor declares.
   */
  readonly topK: number;
  /** The passages the retriever gave: the window, all of it. */
  readonly rankWindowSize: number;
  /** The passages the postprocessors left. */
  readonly kept: number;

  constructor(topK: number, rankWindowSize: number, kept: number) {
    super(
      `The postprocessors kept ${kept} of the ${rankWindowSize} passages of the rank window, fewer than the topK ${topK}, and more can lie past it: give a larger rankWindowSize, or, for stored passages, collapse in the engine retriever, which counts groups (ADR 0028)`,
    );
    this.topK = topK;
    this.rankWindowSize = rankWindowSize;
    this.kept = kept;
  }
}
