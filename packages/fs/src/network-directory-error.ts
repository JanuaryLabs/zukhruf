import { errors } from './errors.ts';

/** The directory is on a file system that other machines share, where file locks do not hold. */
export class NetworkDirectoryError extends Error {
  override readonly name = 'NetworkDirectoryError';
  static {
    errors.brandOperational(this, 'NetworkDirectoryError');
  }
  readonly directory: string;
  /** The network file system the directory is on, for example `NFS`. */
  readonly fileSystem: string;

  constructor(directory: string, fileSystem: string) {
    super(
      `The directory ${JSON.stringify(directory)} is on a network file system (${fileSystem}), where file locks are not shared reliably between machines. Use a local directory.`,
    );
    this.directory = directory;
    this.fileSystem = fileSystem;
  }
}
