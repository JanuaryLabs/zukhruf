/** The tracker of an eval has no final emissions data, as when another codecarbon run holds the lock, so the eval has no row in the CSV. */
export class NoEmissionsRowWarning extends Error {
  readonly code = 'ZUKHRUF_MTEB_NO_EMISSIONS_ROW';
  readonly detail: string;

  constructor(failure: unknown, { file }: { file: string }) {
    super(
      `The eval has no emissions row: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'NoEmissionsRowWarning';
    this.detail = `file: ${file}`;
  }
}
