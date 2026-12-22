/** The type of a process warning about the container of a call that failed or of a lost lease, which the engine did not remove. */
export class DockerLeaseWarning extends Error {
  readonly code = 'ZUKHRUF_DOCKER_LEASE_REMOVE_FAILED';
  readonly detail: string;

  constructor(failure: unknown, container: string) {
    super(
      `The removal of the container of a failed call or of a lost lease failed: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'DockerLeaseWarning';
    this.detail = `container: ${container}`;
  }
}
