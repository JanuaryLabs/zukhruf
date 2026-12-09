/**
 * The process could not start: its file is not there or is not executable,
 * or the system refused the spawn (`E2BIG` for arguments past its limit,
 * `EAGAIN`, `ENOMEM`). The `cause` is the error of the file or of the spawn,
 * with its `code`. The message names the file and never the arguments, because
 * arguments can hold prompts or secrets.
 */
export class StartError extends Error {
  override readonly name = 'StartError';
}
