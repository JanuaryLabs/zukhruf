import { readText } from './error-codec.ts';

/**
 * A notification waited for the connection, and the channel refused it when
 * it went out. Nothing waits for a notification, so the refusal goes to the
 * process.
 */
export class ClientWarning extends Error {
  readonly code = 'ZUKHRUF_RPC_NOTIFICATION_REFUSED';
  readonly detail: string;

  constructor(refusal: unknown, { method }: { method: string }) {
    const text = readText(refusal);
    super(
      text === undefined
        ? 'The channel refused a notification that waited for the connection with a value that has no readable message, and the client drops it.'
        : `The channel refused a notification that waited for the connection, and the client drops it: ${text}`,
      { cause: refusal },
    );
    this.name = 'ClientWarning';
    this.detail = `method: ${method}`;
  }
}
