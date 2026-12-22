/** The name belongs to a container that is no lease, so no wait frees it. */
export class NameTakenError extends Error {
  /** Not `name`: that is the name of the error class. */
  readonly takenName: string;
  /** The id of the container that has the name. */
  readonly container: string;

  constructor(takenName: string, container: string) {
    super(
      `The container ${container} has the name ${JSON.stringify(takenName)} and is no lease.`,
    );
    this.name = 'NameTakenError';
    this.takenName = takenName;
    this.container = container;
  }
}
