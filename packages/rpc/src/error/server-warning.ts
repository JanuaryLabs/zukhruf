import { readText } from './error-codec.ts';

/** A notification's method failed on this end. Nothing answers a notification, so the failure goes to the process. */
export class ServerWarning extends Error {
  readonly code = 'ZUKHRUF_RPC_NOTIFICATION_FAILED';
  readonly detail: string;

  constructor(failure: unknown, { method }: { method: string }) {
    const text = readText(failure);
    super(
      text === undefined
        ? "A notification's method threw a value that has no readable message, and the server goes on."
        : `A notification's method failed, and the server goes on: ${text}`,
      { cause: failure },
    );
    this.name = 'ServerWarning';
    this.detail = `method: ${method}`;
  }
}
