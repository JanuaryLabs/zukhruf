/** The type of a process warning about a container of an aborted call that the engine did not remove. */
export class DockerLeaseWarning extends Error {
  readonly code = 'ZUKHRUF_DOCKER_LEASE_REMOVE_FAILED';
  readonly detail: string;

  constructor(failure: unknown, container: string) {
    super(
      `The removal of the container of an aborted call failed, and it stays, never started: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'DockerLeaseWarning';
    this.detail = `container: ${container}`;
  }
}
